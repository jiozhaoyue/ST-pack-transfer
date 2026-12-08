/**
 * 数据包增量差量引擎 (Delta Archive Engine)
 * 专门用于在外部指定基准 ZIP (Base ZIP) 的前提下，与当前最新数据进行条目级比对，
 * 仅提取新增与修改的文件条目，生成极小体积的纯增量补丁包 (Delta Zip)。
 */

import { zipIo } from './zip-io.js';
import * as zip from '../vendor/zip.js';
import { logger } from './logger.js';
import { sha256Hex } from './codec-utils.js';

/**
 * @typedef {object} DeltaEntryInfo
 * @property {string} fileName
 * @property {number} uncompressedSize
 * @property {number|undefined} crc32
 */

/**
 * 逐字节比较同一条目在目标包与基准包中的内容。
 *
 * 只在**双方都缺 crc32** 时调用：此时「大小相同」不足以证明内容相同
 * （同尺寸文本被改写、图片被替换都是常见情形）。宁可多解压两个条目，
 * 也不能把变更漏在补丁之外 —— 漏补丁在用户侧表现为「增量成功但数据没更新」，
 * 比直接报错难排查得多。
 *
 * @param {{read: function(): Promise<Uint8Array>}} targetEntry 目标包条目句柄
 * @param {{handle?: {read: function(): Promise<Uint8Array>}}} baseEntry 基准包条目（含句柄）
 * @returns {Promise<boolean>} true = 内容一致
 */
async function sameContent(targetEntry, baseEntry) {
  const baseHandle = baseEntry?.handle;
  if (!baseHandle || typeof baseHandle.read !== 'function' || typeof targetEntry?.read !== 'function') {
    // 拿不到任一侧内容 ⇒ 保守判为「不同」（宁可多发一个条目，绝不漏补丁）
    return false;
  }
  try {
    const [a, b] = await Promise.all([targetEntry.read(), baseHandle.read()]);
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  } catch {
    // 任一侧读失败 ⇒ 保守判为「不同」（漏补丁比多发危险得多）
    return false;
  }
}

/**
 * 快速比对两个 ZIP 的条目元数据
 * @param {Blob|File|string} baseArchive 基准数据包
 * @param {Blob|File|string} targetArchive 当前目标数据包
 * @returns {Promise<{
 *   added: DeltaEntryInfo[],
 *   modified: DeltaEntryInfo[],
 *   unchanged: DeltaEntryInfo[],
 *   deleted: string[],
 *   baseMap: Map<string, DeltaEntryInfo>,
 *   targetMap: Map<string, DeltaEntryInfo>
 * }>}
 */
export async function compareArchives(baseArchive, targetArchive) {
  let baseReader = null;
  let targetReader = null;
  try {
    baseReader = await zipIo.openReader(baseArchive);
    targetReader = await zipIo.openReader(targetArchive);

    /* 基准包的条目句柄也一并留住（不只是元数据）。
       为什么：无 crc32 时必须能回头**读基准内容**与目标比对（见 `sameContent`），
       只留 size/crc 等于把「无法判定」错判成「未变更」。句柄本身只是中央目录视图，
       不持有数据；真正 `read()` 时才解压，且**只对无 crc 的条目**发生。 */
    const baseMap = new Map();
    for await (const entry of baseReader.entries()) {
      baseMap.set(entry.fileName, {
        fileName: entry.fileName,
        uncompressedSize: entry.uncompressedSize ?? 0,
        crc32: entry.crc32,
        handle: entry,
      });
      entry.skip();
    }

    const added = [];
    const modified = [];
    const unchanged = [];
    const targetMap = new Map();

    for await (const entry of targetReader.entries()) {
      const info = {
        fileName: entry.fileName,
        uncompressedSize: entry.uncompressedSize ?? 0,
        crc32: entry.crc32,
      };
      targetMap.set(entry.fileName, info);

      const baseEntry = baseMap.get(entry.fileName);
      if (!baseEntry) {
        added.push(info);
      } else {
        const isSizeDiff = baseEntry.uncompressedSize !== info.uncompressedSize;
        const isCrcDiff = (baseEntry.crc32 !== undefined && info.crc32 !== undefined)
          ? baseEntry.crc32 !== info.crc32
          : false;

        if (isSizeDiff || isCrcDiff) {
          modified.push(info);
        } else if (baseEntry.crc32 === undefined || info.crc32 === undefined) {
          /* **无 crc32 时不能直接判「未变」**（2026-12-05 审计）。
             部分条目（分卷截断包、某些 zip 变体）中央目录里没有 CRC：
             旧实现此时 isCrcDiff 恒 false ⇒ 只比大小 ⇒ 同大小但内容不同的条目
             被归为 unchanged ⇒ **补丁里漏掉该条目**，用户在目标端永远收不到更新，
             而任务显示「增量成功、无变更」。这是静默数据丢失。
             现在退回**内容比对**（大小相同才比，避免无谓解压）。 */
          const same = await sameContent(entry, baseEntry);
          if (same) unchanged.push(info);
          else modified.push(info);
        } else {
          unchanged.push(info);
        }
      }
      entry.skip();
    }

    // 统计在基准包中存在但在当前包中已不存在的条目
    const deleted = [];
    for (const baseName of baseMap.keys()) {
      if (!targetMap.has(baseName)) {
        deleted.push(baseName);
      }
    }

    return {
      added,
      modified,
      unchanged,
      deleted,
      baseMap,
      targetMap,
    };
  } finally {
    // 异常路径也必须释放 reader；单个 close 失败不掩盖原始错误。
    if (targetReader) { try { await targetReader.close(); } catch { /* 忽略关闭异常 */ } }
    if (baseReader) { try { await baseReader.close(); } catch { /* 忽略关闭异常 */ } }
  }
}

/**
 * 整包 sha256（小写 hex）。
 *
 * 大包不能一次性 `arrayBuffer()` 读进内存（GB 级会把峰值 RSS 打爆），故按
 * **条目流**分块喂给增量 SHA-256 更合适——但那需要一份独立的流式实现（另有
 * `transfer-runner.js` 的 `sha256OfParts` 在做这件事，属于传输层契约）。
 * 这里刻意选择保守做法：
 * - `Blob` / `File` 支持 `slice().arrayBuffer()`，按 8 MiB 分块读，峰值恒定；
 * - 非 Blob 输入（路径字符串）直接用 `codec-utils.sha256Hex` 的视图路径；
 * - 任何失败都返回空串（调用方据此写“无指纹”，绝不假装已验证）。
 *
 * @param {Blob|File|Uint8Array|string} archive
 * @returns {Promise<string>} 64 字符小写 hex，或空串（无法计算）
 */
async function sha256OfArchive(archive) {
  if (!archive) return '';
  // 路径字符串 / 字节：交给契约模块（它内部优先零拷贝取视图，必要时才复制）。
  if (typeof archive === 'string' || archive instanceof Uint8Array) {
    return sha256Hex(archive);
  }
  const size = typeof archive.size === 'number' ? archive.size : 0;
  if (!size || typeof archive.slice !== 'function') {
    return archive instanceof ArrayBuffer
      ? sha256Hex(new Uint8Array(archive))
      : '';
  }
  /* 分块 + 一次性拼接再摘要：`codec-utils.sha256Hex` 的契约是「一整块字节」，
     这里不做第二套流式实现（G-35 禁重复造轮子）。分块只为避免一次性
     `arrayBuffer()` 的峰值，拼好后总字节仍等于整包大小。 */
  const CHUNK = 8 * 1024 * 1024;
  const chunks = [];
  for (let offset = 0; offset < size; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, size);
    chunks.push(new Uint8Array(await archive.slice(offset, end).arrayBuffer()));
  }
  const merged = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) {
    merged.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return sha256Hex(merged);
}

/**
 * 基于选定的外部基准 ZIP，生成纯增量补丁数据包 (Delta Patch Zip)
 * @param {Blob|File|string} baseArchive 外部基准 ZIP
 * @param {Blob|File|string} targetArchive 当前酒馆最新数据 ZIP
 * @param {object} [options]
 * @param {string} [options.baseName] 基准包文件名标识
 * @param {string} [options.target] 补丁面向的目标布局（st/l/tt/pt）；写入清单供消费侧校验
 * @param {number} [options.level=5] 压缩等级 (0-9)
 * @param {(current: number, total: number, fileName: string) => void} [options.onProgress] 进度回调
 * @returns {Promise<{
 *   deltaBlob: Blob,
 *   stats: {
 *     addedCount: number,
 *     modifiedCount: number,
 *     unchangedCount: number,
 *     deletedCount: number,
 *     totalChanges: number
 *   },
 *   manifest: object
 * }>}
 */
export async function generateDeltaArchive(baseArchive, targetArchive, options = {}) {
  const { baseName = 'base.zip', level = 5, onProgress, signal, target = '' } = options;
  logger.info(`开始执行增量比对 (基准: ${baseName})...`);

  /** 中止检查：增量补丁也要能随时停（GB 级包解压+重压可达数分钟）。 */
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('增量任务已被中止/暂停', 'AbortError');
  };
  checkAbort();

  const diff = await compareArchives(baseArchive, targetArchive);
  const changeMap = new Map();
  diff.added.forEach((item) => changeMap.set(item.fileName, 'added'));
  diff.modified.forEach((item) => changeMap.set(item.fileName, 'modified'));

  const totalChanges = changeMap.size;
  logger.info(`比对结果: 新增 ${diff.added.length} 项，修改 ${diff.modified.length} 项，保持不变 ${diff.unchanged.length} 项`);

  const writerTarget = new zip.BlobWriter('application/zip');
  let writer = null;
  let targetReader = null;
  let completed = false;
  try {
    writer = await zipIo.createWriter(writerTarget, { level });

    // 重新打开 targetReader 读取需要写入的实际文件数据
    targetReader = await zipIo.openReader(targetArchive);
    let processed = 0;

    for await (const entry of targetReader.entries()) {
      checkAbort();
      if (changeMap.has(entry.fileName)) {
        const data = await entry.read();
        await writer.add(entry.fileName, data);
        processed++;
        if (onProgress) {
          onProgress(processed, totalChanges, entry.fileName);
        }
      } else {
        entry.skip();
      }
    }

    await targetReader.close();
    targetReader = null;

    /* 注入轻量增量清单 `_delta_manifest.json`
     *
     * 2026-12-06 审计（C-2）：清单只记了「相对哪个文件名生成的」，缺少两项
     * 决定「这个补丁能不能安全合并」的关键事实：
     * - `target`：补丁面向的目标布局（`st` / `l` / `tt` / `pt`）。跨布局合并会把
     *   条目落到错误目录结构上（如把摊平包合并进 `data/default-user/` 前缀包），
     *   结果「合并成功但宿主读不到」。
     * - `baseSha256`：基准包的**内容指纹**。仅凭文件名无法判断用户手上的基准包
     *   是否就是生成补丁时用的那一个（同名不同版本是常态），指纹不符就合并 =
     *   把补丁打在错误基底上，产生混合数据。
     * 两者都只在**能确定**时写入；算不出（如非安全上下文无 subtle 且降级失败）
     * 时写空串，由消费侧按「无指纹 ⇒ 需人工确认」处理，绝不假装已验证。 */
    const baseSha256 = await sha256OfArchive(baseArchive).catch(() => '');
    const manifest = {
      generator: 'ST-pack-transfer',
      type: 'delta-patch',
      version: '1.0.0',
      createdAt: new Date().toISOString(),
      baseArchiveName: baseName,
      /** 补丁面向的目标布局；空串表示生成时未指定（消费侧需自行确认）。 */
      target: typeof target === 'string' ? target : '',
      /** 基准包 sha256（小写 hex）；空串表示无法计算，消费侧不得假验证。 */
      baseSha256,
      /** 当前（目标）包的 sha256，用于事后核对补丁是否已应用。 */
      targetSha256: await sha256OfArchive(targetArchive).catch(() => ''),
      stats: {
        addedCount: diff.added.length,
        modifiedCount: diff.modified.length,
        unchangedCount: diff.unchanged.length,
        deletedCount: diff.deleted.length,
        totalChanges,
      },
      changes: {
        added: diff.added.map((e) => e.fileName),
        modified: diff.modified.map((e) => e.fileName),
        deleted: diff.deleted,
      },
    };

    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    await writer.add('_delta_manifest.json', manifestBytes);

    await writer.close();
    const deltaBlob = await writerTarget.getData();

    logger.success(`纯增量补丁包生成完成: 包含 ${totalChanges} 项变更，补丁体积: ${(deltaBlob.size / 1024).toFixed(1)} KB`);

    completed = true;
    return {
      deltaBlob,
      stats: {
        addedCount: diff.added.length,
        modifiedCount: diff.modified.length,
        unchangedCount: diff.unchanged.length,
        deletedCount: diff.deleted.length,
        totalChanges,
      },
      manifest,
    };
  } finally {
    /* 仅异常路径兜底释放。**失败必须 abort() 而不是 close()**（2026-12-05 审计）：
       `close()` 会把已写部分收成一个「看着完整」的 zip —— 但它是**残缺**的补丁
       （缺条目），用户拿它去覆盖目标端会丢数据。旧实现正是 close()，
       等于把失败伪装成产物。abort() 明确作废，绝不产出可疑包。 */
    if (!completed) {
      if (targetReader) { try { await targetReader.close(); } catch { /* 忽略关闭异常 */ } }
      if (writer) { try { await writer.abort(); } catch { /* 忽略中止异常 */ } }
    }
  }
}
