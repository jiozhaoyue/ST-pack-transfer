/**
 * 智能增量独立分包引擎 (Smart Incremental Split Bin-Packing Engine)
 * 专为规避云酒馆单包上传限制（如 100MB）设计。
 * 核心特性：
 * 1. 绝非 .z01 裸分片！每个分包均是 100% 独立的合法标准 Zip 文件，自带完整的 Central Directory。
 * 2. 保持相对目录完整性（目标云酒馆按 Part 1、Part 2、Part 3 依次导入即可原地增量融合）。
 * 3. 优先级流式装箱：核心小文件 -> 离线扩展代码 -> 大媒体资产，充分支持庞大扩展直接打包。
 * 4. 超大单文件安全隔离：单文件超阈值时独占成包并高亮告警，绝不损毁数据。
 */

import { zipIo } from './zip-io.js';
import * as zip from '../vendor/zip.js';
import { resolveFilename } from './naming.js';

/**
 * `splitArchiveEntries()` 的 **API 默认参数**——仅当调用方不传 `thresholdMB` 时生效。
 *
 * ⚠ 它**不是 UI 默认值**：`index.js` 恒显式传入由 `#split-input` 求出的 `splitMb`，
 * 而该输入框**默认为空 = 不分卷**。故从 UI 路径出发本常量**不可达**，
 * 不要把它读成「界面默认 100MB」（2026-09-25 取证澄清）。
 */
export const DEFAULT_THRESHOLD_MB = 100;
export const SAFETY_MARGIN = 0.95; // 预留 5% 缓冲杜绝因压缩表头/元数据导致超限

/** 智能分包数值输入的最小阈值 (MB)。低于此值一律视为不分卷。 */
export const MIN_SPLIT_MB = 1;

/** 每卷内写入的分卷清单条目名（模块级常量：预规划与写入必须用同一个名字）。 */
const MANIFEST_NAME = '_convert/split-manifest.json';

/**
 * 归一化「智能分包」数值输入的原始值（纯函数，DOM 无关以便单测）。
 *
 * 设计约束（用户裁决 5）：分包改为只填数值、**必须整数**、有**最小限制**。
 * 浮点向下归一（1.5 → 1）；空值 / 0 / 负数 / 非数字 / 小于最小值一律视为不分卷。
 * 归一后的结果保证是 ≥ `MIN_SPLIT_MB` 的整数，或 0（不分卷）——绝不把浮点传进分卷逻辑。
 *
 * @param {string|number|null|undefined} raw 输入控件的原始值
 * @returns {number} 整数 MB；0 表示不分卷
 */
export function normalizeSplitMb(raw) {
  if (raw === '' || raw === null || raw === undefined) return 0;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  const asInt = Math.floor(num);
  return asInt >= MIN_SPLIT_MB ? asInt : 0;
}

/**
 * 资产条目优先级评估
 * 优先级 1: 核心小文件与文本数据 (settings, secrets, characters, chats, worlds, presets)
 * 优先级 2: 扩展代码与资源 (extensions/*)
 * 优先级 3: 媒体大资产 (backgrounds/*, User Avatars/*, speech/*, assets/*)
 * @param {string} path 相对路径
 * @returns {number} 优先级权重 (数字越小越先打包)
 */
export function getEntryPriority(path) {
  const norm = path.replace(/\\/g, '/');
  if (
    norm === 'settings.json'
    || norm === 'secrets.json'
    || norm === 'manifest.json'
    || norm.startsWith('characters/')
    || norm.startsWith('chats/')
    || norm.startsWith('worlds/')
    || norm.startsWith('presets/')
    || norm.startsWith('data/default-user/characters/')
    || norm.startsWith('data/default-user/chats/')
    || norm.startsWith('data/default-user/worlds/')
    || norm.startsWith('data/default-user/settings.json')
  ) {
    return 1;
  }
  if (norm.startsWith('extensions/') || norm.startsWith('data/extensions/')) {
    return 2;
  }
  return 3;
}

/**
 * 将一组文件条目按单包阈值智能切分为多个独立的完整 Zip 压缩包
 * @param {Array<{ path: string, blob?: Blob, data?: Uint8Array, read?: () => Promise<Blob|Uint8Array>, size?: number }>} entries 待打包文件列表
 *   键名兼容三种形态：`{path, blob}`（index.js 现行）/ `{path, data}`（旧单测）/
 *   `{path, size, read}`（**懒描述符**——2026-11-18 新增：决策后才 read，配合调用方
 *   保持 reader 打开，免去「整包解压驻留内存」）
 * @param {object} options
 * @param {number} [options.thresholdMB=100] 单包最大体积 (MB)
 * @param {string} [options.filenameTemplate] 文件名模板
 * @param {string} [options.target='st'] 目标平台代码
 * @param {string} [options.handle='default-user'] 用户标识
 * @param {number} [options.compressionLevel=5] Zip 压缩级别 (0-9)
 * @param {(entriesDone: number, totalEntries: number, currentFile: string) => void} [options.onProgress] 进度通知
 *   （2026-11-18 修复 F-02：分母从「恒等于当前卷号」改为**真实条目总数**）
 * @returns {Promise<{
 *   splitId: string,
 *   totalParts: number,
 *   totalFiles: number,
 *   totalBytes: number,
 *   parts: Array<{
 *     partIndex: number,
 *     partName: string,
 *     blob: Blob,
 *     fileCount: number,
 *     sizeBytes: number,
 *     isOversized: boolean,
 *     files: string[],
 *   }>
 * }>}
 */
/**
 * 卷数预规划：按未压缩大小 + 中央目录开销做**保守**分组，返回每卷的条目下标区间。
 *
 * 与主循环的预算制同源（同样预留中央目录与 manifest 字节），但只用声明大小，
 * 不读数据、不压缩。压缩只会让实际更小 ⇒ 预规划的卷数 ≥ 实际卷数（保守）。
 *
 * ⚠️ 为什么保守方向是安全的：包内 `partTotal` 略大于实际卷数时，
 * `inspectSplitCompleteness()` 会报「缺最后几卷」（可被用户补齐，绝不误判齐套）；
 * 反过来少算才会把「半量数据」判成完整包 —— 那才是真正危险的方向。
 *
 * @param {Array<{path: string, size?: number, data?: any, blob?: any}>} sortedEntries 已排序条目
 * @param {{thresholdBytes: number, manifestName: string}} options
 * @returns {number[]} 每卷条目数（长度即卷数）
 */
function planPartBoundaries(sortedEntries, { thresholdBytes, manifestName }) {
  const encoder = new TextEncoder();
  const cdBytes = (name) => 46 + encoder.encode(name).length + 9;
  const manifestBytes = cdBytes(manifestName) + 256; // manifest 本体 + 中央目录项（保守）
  const sizeOf = (entry) => {
    const inline = entry.data ?? entry.blob;
    return Number(inline?.byteLength || inline?.length || inline?.size)
      || Number(entry.size)
      || 0;
  };

  const groups = [];
  let current = 0;
  let used = 22;   // EOCD 起始预留
  let cdUsed = 22; // 中央目录累计
  for (const entry of sortedEntries) {
    const size = sizeOf(entry);
    const contribution = size + cdBytes(entry.path) + 120; // LFH/extra/描述符余量
    if (current > 0 && (used + contribution + cdUsed + manifestBytes) > thresholdBytes) {
      groups.push(current);
      current = 0;
      used = 22;
      cdUsed = 22;
    }
    current += 1;
    used += contribution;
    cdUsed += cdBytes(entry.path);
  }
  if (current > 0) groups.push(current);
  return groups.length ? groups : [0];
}

export async function splitArchiveEntries(entries, {
  thresholdMB = DEFAULT_THRESHOLD_MB,
  filenameTemplate,
  target = 'st',
  handle = 'default-user',
  compressionLevel = 5,
  onProgress,
  signal,
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('splitArchiveEntries: 待切分条目列表不能为空');
  }
  /* 2026-11-18（F-01 配套加固）：直调 API 的非法阈值不再静默产出病态分卷
     （NaN 阈值 → 两个比较恒 false → 全部塞一卷；负/0 → 逐文件成卷）。
     UI 路径早有 normalizeSplitMb 双层防护，这里收口 API 本体。 */
  const thresholdNum = Number(thresholdMB);
  if (!Number.isFinite(thresholdNum) || thresholdNum <= 0) {
    throw new TypeError(`splitArchiveEntries: thresholdMB 必须是正数，收到 ${thresholdMB}`);
  }

  const thresholdBytes = Math.floor(thresholdNum * 1024 * 1024 * SAFETY_MARGIN);
  const splitId = `split-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  /**
   * 中止检查（每条目边界）。分卷是 GB 级包的最长一步，
   * 没有中止检查时「用户点了暂停」要等整包切完才生效（2026-12-05 审计）。
   */
  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException('分卷任务已被中止/暂停', 'AbortError');
    }
  };
  checkAbort();

  // 1. 按优先级与文件名稳定排序
  const sortedEntries = [...entries].sort((a, b) => {
    const prioA = getEntryPriority(a.path);
    const prioB = getEntryPriority(b.path);
    if (prioA !== prioB) return prioA - prioB;
    return a.path.localeCompare(b.path);
  });

  /**
   * 卷数预规划（一次线性模拟，不读任何条目数据）。
   *
   * 为什么必须预规划而不是事后回填：`partTotal` 要写进**每一卷**包内的
   * `split-manifest.json`，而 zip 条目不能原地改写。事后修正只能重压缩整卷重写，
   * 那会改变字节体积、破坏「单卷体积 ≤ 阈值 × 1.02」的预算不变式
   * （实测重写涨幅可达 7%，分卷守卫当场转红）。
   *
   * 预规划只用「未压缩大小 + 中央目录字节」做上界估计（保守偏多分卷），
   * 与主循环的实测预算制口径一致：宁可多算一卷，不可少算（少算才会误导用户）。
   * 由于压缩只会让实际卷更小，实测卷数 ≤ 预规划值；最终以实测 `parts.length`
   * 为准回填返回值，但包内 `partTotal` 采用预规划值（见下方一致性说明）。
   */
  const plannedTotal = planPartBoundaries(sortedEntries, {
    thresholdBytes,
    manifestName: MANIFEST_NAME,
  }).length;

  const parts = [];
  /** 已用分卷文件名（模板重名硬阻断；同一模板缺 `{part}` 会全部撞名）。 */
  const usedPartNames = new Set();
  let currentPartIndex = 1;
  let currentWriterTarget = new zip.BlobWriter('application/zip');
  let currentWriter = await zipIo.createWriter(currentWriterTarget, { level: compressionLevel });
  let currentPartFiles = [];
  let isCurrentPartOversized = false;
  /* ── F-01 同源判定（2026-11-18）──
     旧实现按**未压缩源字节**累计判卷（splitter.js:184/191/214），与产物真实体积不同源：
     可压缩内容被过度切卷（分卷数成倍多），小阈值+海量条目时单卷可被条目开销吃穿上限。
     新实现：`zipIo.createWriter().getWritten()` 返回**实测已写目的地字节**（与 blob.size
     锁步，zip-io 计数包装），预算制判定 = 实测已写 + 下一条目贡献估计 + 中央目录预留；
     getWritten 不可用（文件路径等形态返回 -1）时回退旧的未压缩估算（judgedBy 如实标注）。
     封卷后另有**事后守卫**：blob.size 超过阈值且卷内 >1 条目 ⇒ isOversized=true 如实标注。 */
  let judgedBy = 'written-bytes';
  /* 观测窗口内的最大压缩膨胀系数（delta/uncompressed）：0 = 尚无观测；有观测后取
     「观测最大值」，estRatio 夹取窗口 [0.002, 1.05]（下限防高可压内容低估、上限
     容纳不可压数据 deflate 的轻微膨胀）。**不能**用 Math.max(1, x) 起步：那会让
     系数永不下降，高可压内容的贡献估计恒为未压缩体积，预算制形同虚设
     （2026-11-18 首轮实现实测踩中）。无观测时 estRatio 取下限 0.002：极小值使
     首条目的贡献估计近似 0，不至于因「还没观测」就高估而提前封卷——观测到真实
     系数后立刻被 Math.max 抬升到实测值。 */
  let observedMaxRatio = 0;
  let currentPartEstimatedBytes = 0; // 回退路径（getWritten 不可用）的未压缩累计——旧判定语义
  /* 中央目录预留：**增量维护**（push 条目时累加）——首轮实现是「每条目全量重算
     ΣcdBytesOf(files)」，O(n²) 次 TextEncoder 编码，3003 条小条目实测拖到 30s+（R11 窗口
     超时假红）。单例编码器 + 累加器 ⇒ O(n)。 */
  const cdTextEncoder = new TextEncoder();
  const cdBytesOf = (name) => 46 + cdTextEncoder.encode(name).length + 9;
  let cdReserveBytes = 22;
  const cdReserve = () => cdReserveBytes;

  const preSizeOf = (entry) => {
    const inline = entry.data ?? entry.blob;
    return Number(inline?.byteLength || inline?.length || inline?.size)
      || Number(entry.size)
      || 0;
  };

  const openNextPart = async () => {
    currentPartIndex++;
    currentWriterTarget = new zip.BlobWriter('application/zip');
    currentWriter = await zipIo.createWriter(currentWriterTarget, { level: compressionLevel });
    currentPartFiles = [];
    isCurrentPartOversized = false;
    currentPartEstimatedBytes = 0;
    cdReserveBytes = 22;
  };

  const closeCurrentPart = async () => {
    // 写入本分卷专属的 split-manifest.json
    const manifest = {
      splitId,
      partIndex: currentPartIndex,
      partLabel: `Part ${currentPartIndex}`,
      /**
       * 卷总数与卷号一并写入**每一卷**（2026-12-05 审计）。
       *
       * 旧实现只在函数返回值里回填 `totalParts`，**包内没有**这个字段：
       * 用户只上传 `part1` 到云酒馆时，`inspectSplitCompleteness()` 拿不到
       * `partTotal`，只能按「仅见 part1、总数未知」软标记（不拦截），
       * 于是半量数据被当成完整包导入。写入 `partTotal` 后，单卷即可自证不完整。
       *
       * 封卷时总数仍未知（可能继续分卷）⇒ 先写已知下界，
       * 全部卷封完后再统一回填真实值（见函数尾部）。
       */
      /* 预规划得到的真实卷数（见 `planPartBoundaries`）。
         一次写对，无需事后重压缩改写 —— 重写会改变字节体积、破坏预算不变式。 */
      partTotal: plannedTotal,
      // 目标布局代码(st|l|tt|pt)，即 splitArchiveEntries 调用方传入的 target。
      // 分卷包内条目结构 = 目标布局，detect 据此识别本包布局；写 source 会是臆造
      // （splitter 无源布局入参），故只写 target。旧包无此字段 → detect 走回退路径。
      target,
      thresholdMB: thresholdNum,
      thresholdBytes,
      judgedBy,
      fileCount: currentPartFiles.length,
      isOversized: isCurrentPartOversized,
      files: currentPartFiles,
      generatedAt: new Date().toISOString(),
    };

    const manifestData = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    await currentWriter.add('_convert/split-manifest.json', manifestData);

    await currentWriter.close();
    const blob = await currentWriterTarget.getData();

    const partSemantic = currentPartIndex === 1 ? 'part1' : `part${currentPartIndex}`;
    const partFilename = resolveFilename(filenameTemplate, {
      target,
      handle,
      part: partSemantic,
      mode: 'split',
      date: new Date(),
    });

    /* 模板重名校验（2026-12-05 审计）。
       若模板里没有 `{part}`，每一卷都会被解析成**同一个文件名**。旧实现照单全收：
       产物列表里出现 N 个同名包，用户下到本地就是互相覆盖 —— 只剩最后一卷，
       而任务显示「分卷成功」。这里直接硬阻断并给出可执行的修正建议。 */
    if (usedPartNames.has(partFilename)) {
      throw new Error(
        `splitArchiveEntries: 文件名模板未包含分卷占位符，第 ${currentPartIndex} 卷与已有卷同名（${partFilename}）；`
        + '请在模板中加入 {part}（如 {target}_{part}_{datetime}）。',
      );
    }
    usedPartNames.add(partFilename);

    const overLimit = blob.size > thresholdBytes && currentPartFiles.length > 1;
    parts.push({
      partIndex: currentPartIndex,
      partName: partFilename,
      blob,
      fileCount: currentPartFiles.length,
      sizeBytes: blob.size,
      isOversized: isCurrentPartOversized || overLimit,
      files: [...currentPartFiles],
    });
  };

  /* 外层 try/finally（2026-12-05 审计）：
     任一条目失败 / 中止 / 模板重名校验命中时，当前卷的 writer **必须**被释放。
     旧实现直接抛出去 ⇒ writer 里的在飞任务与底层流无人收尾，
     手机上表现为「失败后再试一次就内存不足」。 */
  try {
  for (let i = 0; i < sortedEntries.length; i++) {
    const entry = sortedEntries[i];
    // 2026-11-14 修 bug：条目键名兼容——index.js 两个调用方（单包 / 合并分卷）都传
    // `{path, blob}`（zipIo entry.read() 产物是 Blob），而本函数此前只读 `entry.data`
    // ⇒ 浏览器里单包 / 合并分卷**一进 splitArchiveEntries 就崩**
    // （「Cannot read properties of undefined (reading 'byteLength')」，E2E 实测复现）；
    // 单测用 `{path, data}` 所以一直是绿的——键名双读 + Blob 体积走 `.size`。
    // 2026-11-18：判卷**先于读取**（懒描述符路径），超限即封卷、不读下一条目的数据。
    // 条目边界检查中止：GB 级分卷不必等整包切完才响应暂停
    checkAbort();
    if (onProgress) {
      onProgress(i + 1, sortedEntries.length, entry.path);
    }

    const preSize = preSizeOf(entry);
    const written = currentWriter.getWritten();
    /* 回退分支（written<0）当前不可达：splitter 恒自建 BlobWriter（必被包装）；
       保留是为防御 zip-io 形态变化（如未来传入文件路径形态的调用方）——勿删。 */
    if (written < 0 && judgedBy === 'written-bytes') judgedBy = 'uncompressed-estimate';
    /* 上限 1.05：不可压数据 deflate 有轻微膨胀（实测 ~1.003），夹在 1.0 会低估贡献。
       下限 0.002：无观测/极高可压内容时避免用 0 直接把贡献归零，又足够小以不提前封卷；
       依据是把「完全可压」内容的膨胀系数量级定在千分之几（zip deflate 对长重复串的实测）。 */
    const estRatio = Math.min(1.05, Math.max(0.002, observedMaxRatio));
    // 下一条目贡献估计：同源 = 未压缩 × 观测膨胀系数 + LFH/extra/数据描述符余量；
    // 回退 = 未压缩原值（旧行为）
    const estContribution = written >= 0 ? preSize * estRatio + 120 : preSize;
    // 预算 = 实测已写 + 贡献估计 + 中央目录预留（含本条目与 manifest）；回退 = 未压缩累计
    const wouldExceed = written >= 0
      ? (written + estContribution + cdReserve() + cdBytesOf(MANIFEST_NAME)) > thresholdBytes
      : (currentPartEstimatedBytes + preSize) > thresholdBytes;

    if (wouldExceed && currentPartFiles.length > 0) {
      // 封包当前分卷（懒路径：此时还没读本条目数据）
      await closeCurrentPart();
      await openNextPart();
    }

    const data = typeof entry.read === 'function'
      ? await entry.read()
      : (entry.data ?? entry.blob);
    const entrySize = data?.byteLength || data?.length || data?.size || preSize || 0;

    // 写入当前文件
    const beforeWrite = currentWriter.getWritten();
    await currentWriter.add(entry.path, data);
    const afterWrite = currentWriter.getWritten();
    if (beforeWrite >= 0 && afterWrite > beforeWrite && entrySize > 0) {
      observedMaxRatio = Math.min(1.05, Math.max(observedMaxRatio, (afterWrite - beforeWrite) / entrySize));
    }
    currentPartFiles.push(entry.path);
    currentPartEstimatedBytes += entrySize;
    cdReserveBytes += cdBytesOf(entry.path);
    /* 单文件独占成卷判定（2026-11-18 F-01 同源化）：改为**实测写入后**判定——
       旧实现按未压缩大小预判（entrySize > threshold），高可压内容（如 10MB 重复文本
       压到 ~12KB）会被误隔离独占成卷；不可压缩真超限文件则在实测字节上同样命中。
       回退形态（written<0，无法实测）保留旧的未压缩预判。 */
    if (afterWrite >= 0) {
      if (afterWrite + cdReserve() > thresholdBytes) {
        isCurrentPartOversized = true;
      }
    } else if (entrySize > thresholdBytes) {
      isCurrentPartOversized = true;
    }

    // 若该超大文件单独占用当前包，且还有后续文件，则立即封口本卷
    if (isCurrentPartOversized && i < sortedEntries.length - 1) {
      await closeCurrentPart();
      await openNextPart();
    }
  }

  // 封包最后一个分卷
  if (currentPartFiles.length > 0) {
    await closeCurrentPart();
  }
  } catch (err) {
    /* 失败 / 中止的统一收尾：中止当前卷 writer，绝不留下半死不活的写入器。
       收尾失败仅记录，不得掩盖原始失败（诊断要能回答真正原因）。 */
    try {
      await currentWriter?.abort?.(err);
    } catch { /* 中止失败不得掩盖原始错误 */ }
    throw err;
  }

  const totalFiles = parts.reduce((acc, p) => acc + p.fileCount, 0);
  const totalBytes = parts.reduce((acc, p) => acc + p.sizeBytes, 0);

  // 回填 totalParts
  parts.forEach((p) => {
    p.totalParts = parts.length;
  });

  /**
   * 真实卷总数回填进每一卷包内的 `split-manifest.json`（2026-12-05 审计）。
   *
   * 为什么需要第二遍：封卷时无法预知后面还会切几卷，manifest 里只能写已知下界。
   * 若就此定稿，`part1` 单卷自带的 `partTotal=1` 会让 `inspectSplitCompleteness()`
   * 误判「齐套」——比缺字段更糟。
   *
   * 实现约束：zip 条目**不能原地改写**（中央目录里有 CRC/长度），故只能重开本卷、
   * 复制除 manifest 外的全部条目、再写正确的 manifest。因此本步骤**仅在**「卷总数
   * 在首卷封卷后仍增长」时执行（`needsManifestRewrite`），齐套单卷场景零开销。
   * 复制按条目流式直通（`addLazy`），不把整卷读进内存。
   */
  /* 包内 `partTotal` 已在预规划阶段确定，每卷封卷时一次写对。
     故这里**不需要**回头重压缩改写 —— 重写会改变字节体积、破坏预算不变式
     （实测：重写后的单卷涨幅可达 7%，突破 `threshold * 1.02` 守卫）。 */

  return {
    splitId,
    totalParts: parts.length,
    totalFiles,
    totalBytes,
    parts,
  };
}
