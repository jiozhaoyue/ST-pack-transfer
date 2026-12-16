import * as zip from '../vendor/zip.js';
import { Decompress } from '../vendor/fzstd.js';
import { logger } from './logger.js';

/**
 * 通用标准 zip IO 适配器 (基于自包含 zip.js + fzstd)
 * 支持纯浏览器 Blob/File，同时兼顾 Node 测试环境中的文件路径读写。
 * 原生注册 Method 93 (Zstandard / 7-Zip ZS / TauriTavern) 解码器。
 *
 * 写入管线（并发版）：
 * - 移除旧串行队列（queue.then 链），改为并发滑动窗口直接调用 vendor ZipWriter.add
 *   （vendor add 内部自带互斥与顺序保证，实测并发 50 条目字节级一致）；
 * - addLazy 流式直通保持零拷贝，压缩由 vendor 内部原生 CompressionStream /
 *   Web Worker 完成（浏览器中不占主线程）；
 * - waitForSlot 背压控制在飞条目数；close 时收齐全部在飞写入；
 * - Node 测试环境无 Worker 时 vendor 自动退化主线程，正确性等价。
 */

const HW = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;

/**
 * 是否移动端 / 低内存设备（用于把并发与线程池压下来）。
 *
 * 判据刻意保守：只认**明确的移动信号**，不做「小屏 = 手机」这类猜测 ——
 * 桌面窄窗口不该被降级。`deviceMemory` 是 Chromium 的低内存提示（GB 为单位），
 * 部分浏览器不提供，缺省视为未知（不降级）。
 */
function isMobileOrLowMemory() {
  try {
    if (typeof navigator === 'undefined') return false;
    const ua = String(navigator.userAgent || '');
    if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua)) return true;
    const mem = Number(navigator.deviceMemory);
    if (Number.isFinite(mem) && mem > 0 && mem <= 4) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 并发上限（同时**在写**的条目数）。
 *
 * 移动端必须收敛（2026-12-05 审计）：旧实现固定 `max(2, min(8, cores))`，
 * 而手机上报的 `hardwareConcurrency` 常见 8；8 条流各自持有 256KB 缓冲 +
 * 压缩器状态，在 4GB 手机上就是 OOM 的直接来源（实测大包在 45% 处失败）。
 * 手机上改为 2：吞吐损失有限（瓶颈在 IO 与压缩比），换来的是**不崩**。
 */
const CONCURRENCY = isMobileOrLowMemory()
  ? 2
  : Math.max(2, Math.min(8, HW || 6));

// 262144: zip.js 默认 65536 偏小，大文件流式循环次数过多。移动端减半以降低峰值。
const CHUNK_SIZE = isMobileOrLowMemory() ? 131072 : 262144;

/**
 * vendor 压缩 / 解压线程池上限。
 *
 * 移动端**硬上限 4**（2026-12-05 审计）：请求「至少 4」在桌面上合理（GB 级包
 * 需要它），但手机上每个 worker 都是一份独立的压缩器 + 输入缓冲；
 * 8 核手机按 8 开线程会让 RSS 直接顶到配额上限。收敛到 ≤4 是安全取值。
 */
const MAX_WORKERS = isMobileOrLowMemory()
  ? Math.max(1, Math.min(4, HW))
  : Math.max(4, HW);

zip.configure({
  useWebWorkers: true,
  chunkSize: CHUNK_SIZE,
  maxWorkers: MAX_WORKERS,
});

/**
 * 已压缩内容扩展名集合：对这些条目 deflate 是纯浪费 CPU（压缩率≈0），
 * Store 直存（level 0）可大幅加速写出。
 */
export const STORE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico',
  '.mp4', '.webm', '.mp3', '.ogg', '.wav', '.flac',
  '.db', '.sqlite', '.sqlite3', '.zst', '.7z', '.zip', '.gz', '.br', '.rar',
]);

/**
 * 条目压缩等级分流：已压缩扩展名 → 0 (Store)，其余透传用户等级。
 * @param {string} fileName 条目名（可能带路径）
 * @param {number} userLevel 用户选择的压缩等级 0-9
 * @returns {number} 实际生效的压缩等级
 */
export function entryCompressionLevel(fileName, userLevel) {
  const base = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot === -1) return userLevel;
  return STORE_EXTENSIONS.has(base.slice(dot).toLowerCase()) ? 0 : userLevel;
}

// 注册 Method 93 (Zstandard) 解码器
class ZstdDecompressionStream extends TransformStream {
  constructor() {
    let decompressor;
    super({
      start(controller) {
        decompressor = new Decompress((chunk) => {
          controller.enqueue(chunk);
        });
      },
      transform(chunk) {
        decompressor.push(chunk, false);
      },
      flush() {
        decompressor.push(new Uint8Array(0), true);
      },
    });
  }
}

try {
  zip.registerCodec({
    compressionMethod: 93,
    format: 'zstd',
    DecompressionStream: ZstdDecompressionStream,
  });
} catch {
  // 忽略重复注册
}

/**
 * 归一为 Blob（Browser 的 Blob/File 原样返回；Node 路径读文件）。
 * 读取器与写入器（`appendFrom`）共用同一套归一，避免两份实现漂移。
 * @param {Blob|File|string} source
 * @returns {Promise<Blob>}
 */
async function toBlob(source) {
  if (typeof source !== 'string') return source;
  const fs = await import('node:fs/promises');
  const buffer = await fs.readFile(source);
  return new Blob([buffer], { type: 'application/zip' });
}

/**
 * 读一个 zip 的条目清单（**只读中央目录**：不解压、不读数据流，GB 级包也可忽略开销）。
 *
 * 真增量续传有三处要它，故必须**单一实现**：搬运前登记 `written`、同源校验、中止时的半成品读数。
 * @param {Blob|File|string} source
 * @returns {Promise<Array<{name:string, crc32:number|null, compressedSize:number|null}>>}
 */
export async function readZipEntryManifest(source) {
  const reader = await zipIo.openReader(source);
  const entries = [];
  try {
    for await (const entry of reader.entries()) {
      entries.push({
        name: entry.fileName,
        crc32: entry.crc32 ?? null,
        compressedSize: entry.compressedSize ?? null,
      });
    }
  } finally {
    await reader.close();
  }
  return entries;
}

export const zipIo = {
  /**
   * 打开 ZipReader 读取器
   * @param {Blob|File|string} source
   */
  async openReader(source) {
    const blobSource = await toBlob(source);

    const blobReader = blobSource instanceof zip.BlobReader ? blobSource : new zip.BlobReader(blobSource);
    const reader = new zip.ZipReader(blobReader);
    const rawEntries = await reader.getEntries();

    const fileEntries = rawEntries.filter((e) => !e.directory);
    const zstdCount = fileEntries.filter((e) => e.compressionMethod === 93).length;
    if (zstdCount > 0) {
      logger.info(`检测到 ${zstdCount} 个 7-Zip ZS / TauriTavern Zstandard (Method 93) 压缩文件条目，已激活透明解压`);
    }

    return {
      totalEntries: fileEntries.length,
      async *entries() {
        for (const entry of rawEntries) {
          if (entry.directory) continue;
          yield {
            fileName: entry.filename,
            uncompressedSize: entry.uncompressedSize,
            // compressedSize 是「字节级检索」的读数（真增量续传须证明搬运段零重压缩）
            compressedSize: entry.compressedSize ?? null,
            lastModified: entry.lastModDate ?? null,
            crc32: entry.crc32 ?? null,
            compressionMethod: entry.compressionMethod,
            isDirectory: false,
            // 体检（inspect）专用透传：只读中央目录即可拿到的结构字段。
            // 这些字段对既有调用方（convert / plan / detect）完全无感，纯加性。
            encrypted: entry.encrypted ?? false,
            zipCrypto: entry.zipCrypto ?? false,
            zip64: entry.zip64 ?? false,
            bitFlag: entry.bitFlag ?? null,
            rawBitFlag: entry.rawBitFlag ?? null,
            filenameUTF8: entry.filenameUTF8 ?? false,
            diskNumberStart: entry.diskNumberStart ?? 0,
            offset: entry.offset ?? null,
            openStream: async () => {
              const { readable, writable } = new TransformStream({}, { highWaterMark: 16 });
              /**
               * 读失败时**安全地**把错误转达给消费方。
               *
               * 历史事故（2026-09-26 实测，见任务 `09-26-all-instance-data-sync-e2e`
               * 的 `research/build-packs-blocker.md`）：此行原为 `readable.cancel(err)`。
               * 当消费方（`writer.addLazy` 的 `source.pipeTo(writable)`）**已经锁定**该流时，
               * `cancel()` 自身抛 `ERR_INVALID_STATE: ReadableStream is locked`；该抛出发生在
               * `.catch()` 回调里 ⇒ 升级为**未处理拒绝**，后果是：
               *   ① Node 侧直接杀死进程，且**不留下任何转换错误**；
               *   ② 真正的主错误被这条无意义的 "ReadableStream is locked" 彻底掩盖。
               * 修正：已锁定/已取消时不再 cancel（此时错误本就会经 TransformStream
               * 自然传播给消费方）；cancel 自身的失败也无处可报，显式吞掉。
               */
              entry.getData(writable).catch((err) => {
                if (!readable.locked) {
                  readable.cancel(err).catch(() => {});
                }
              });
              return readable;
            },
            read: async () => {
              return await entry.getData(new zip.Uint8ArrayWriter());
            },
            skip: () => {},
          };
        }
      },
      async close() {
        await reader.close();
      },
    };
  },

  /**
   * 创建 ZipWriter 写入器（并发滑动窗口版）
   * @param {zip.BlobWriter|string} [destination]
   * @param {object} [options]
   * @param {number} [options.level=5] 压缩等级 0(Store)-9(Max)
   * @param {boolean} [options.bufferedWrite=false] 是否让 vendor 为**每条目**建临时流整条缓冲。
   *   默认**关闭**——实测该模式在真实包规模上会永不落盘，见下方说明。
   */
  async createWriter(destination = new zip.BlobWriter('application/zip'), {
    level = 5,
    /**
     * zip.js 的 `bufferedWrite: true` 会为**每一个条目**建一个 `highWaterMark: Infinity`
     * 的临时流，把整条数据缓冲完才写入目标。
     *
     * 实测（2026-09-26，真源包 1602.7 MB / 8683 条目，任务
     * `09-26-all-instance-data-sync-e2e` 的 `research/build-packs-blocker.md`）：
     *   - `bufferedWrite: true`  → 落点文件字节数**恒为 0**、`close()` **永不返回**，
     *     RSS 涨到 1.0–1.5 GB；配合上方 `openStream` 的未处理拒绝还会**杀死进程**。
     *   - `bufferedWrite: false` → **82.4 s 完成**，产出 614 MB，RSS ~330 MB（有界）。
     * 同一份数据、同一落点，唯一变量是该标志。
     *
     * 故默认改为 `false`（直写目标、不做整条缓冲）。确需旧行为的调用方可显式传 `true`。
     */
    bufferedWrite = false,
  } = {}) {
    const isFilePath = typeof destination === 'string';
    /* 2026-11-18（分卷同源修复 · 设计稿方案 B 变体）：对 **BlobWriter 形态**的目的地做
       「原型继承计数包装」——只覆写 `writable` getter，把字节流导向一个计数
       TransformStream 后再流入原生 writer：
       - `getData()` / `close()` 走原型继承，语义零变化（8 处调用方无感）；
       - `getWritten()` 实测与最终 `blob.size` **精确相等**（含中央目录；2026-11-18 实证）；
       - 仅包装 BlobWriter：Uint8ArrayWriter（文件路径分支）继承形态下 vendor 抛
         「Writer not initialized」，且该分支消费 close() 返回值而非 getData——不包装，
         `getWritten()` 返回 -1，splitter 对负值回退旧估算（防御性降级）。
       数据源：分卷阈值判定此前按未压缩源字节（F-01），现在可用实测产物字节同源判定。 */
    let counter = null;
    let writerTarget = isFilePath ? new zip.Uint8ArrayWriter() : destination;
    if (!isFilePath
      && destination instanceof zip.BlobWriter
      && typeof destination.writable?.getWriter === 'function') {
      let bytes = 0;
      const ts = new TransformStream({
        transform(chunk, controller) {
          bytes += (chunk?.byteLength ?? 0);
          controller.enqueue(chunk);
        },
      });
      // 历史事故规避（2026-09-26）：pipeTo 的拒绝必须显式接住并转发 abort，
      // 绝不允许未处理拒绝杀死 Node 进程。
      ts.readable.pipeTo(destination.writable)
        .catch((err) => { try { destination.abort?.(err); } catch { /* 忽略 */ } });
      counter = { written: () => bytes, abort: (e) => ts.writable.abort(e).catch(() => {}) };
      writerTarget = Object.create(destination);
      Object.defineProperty(writerTarget, 'writable', { get: () => ts.writable });
      writerTarget.getWritten = () => bytes;
    }
    const writer = new zip.ZipWriter(writerTarget, { level, bufferedWrite });
    const textEncoder = new TextEncoder();
    const written = new Set();
    /**
     * **正在写入**的条目 —— 背压窗口**只看它**。
     *
     * ⚠️ 绝不可把「已受理但仍在排队」的条目也算进来：那样排队者自身会把窗口占满，
     * `inflight.size` 永远降不到 `CONCURRENCY` 以下，`waitForSlot()` 便会在等待一批
     * **永不 settle** 的 promise 上永久自锁（2026-09-26 用纯形态复刻实测：100 条任务只完成 6 条，
     * 其余 94 条永久饿死。证据见任务 `09-26-all-instance-data-sync-e2e` 的
     * `research/build-packs-blocker.md` 的 Bug D）。
     */
    const inflight = new Set();
    /**
     * **全部未完成**条目（含仍在排队的）—— `close()` 必须等齐它，
     * 否则排队中的条目会被静默丢弃（产出「少了条目但看着完整」的包）。
     */
    const pending = new Set();
    /**
     * 首条目闸门：中央目录首条的顺序语义要求「首条目先落盘，再放开并发」
     * （见原实现的注释）。用显式闸门表达，**不再**靠 `firstEntryDone` 顺带承担背压 ——
     * 原写法把窗限放在 `if (!firstEntryDone)` **之后**，而 `convert()` 是在紧凑循环里
     * **同步、不 await** 地投递全部条目，于是所有任务开跑时该标志仍为 `false`，
     * **全部走首条目分支、无一经过背压** ⇒ 无界并发（Bug C）。
     */
    let firstEntryClaimed = false;
    let releaseFirstEntry = null;
    /** 已中止标记：`close()` 据此拒绝产出「看着完整、实则缺条目」的假包。 */
    let aborted = false;
    const firstEntryGate = new Promise((resolve) => { releaseFirstEntry = resolve; });
    // Store 直存统计（report 消费）：命中已压缩扩展名而绕过 deflate 的条目数与字节量
    const storeStats = { count: 0, bytes: 0 };

    /** 登记一个**正在写入**的条目（占用背压窗口）。只许包住「真正在写」的那段。 */
    function track(promise) {
      const wrapped = promise.finally(() => inflight.delete(wrapped));
      inflight.add(wrapped);
      return wrapped;
    }

    /** 登记一个**已受理、可能仍在排队**的条目（不占背压窗口，但 `close()` 要等它）。
     *  附带条目名：`close()` 汇总失败时必须能报出**究竟哪个条目写坏了**，绝不吞成假完整包。 */
    function enqueue(promise, name = '(未命名条目)') {
      const wrapped = promise.finally(() => pending.delete(wrapped));
      wrapped.__entryName = name;
      pending.add(wrapped);
      return wrapped;
    }

    /** 认领「首条目」身份。必须在**同步**段调用（IIFE 起跑前），否则认领会飘。 */
    function claimFirst() {
      if (firstEntryClaimed) return false;
      firstEntryClaimed = true;
      return true;
    }

    function levelFor(name) {
      const lv = entryCompressionLevel(name, level);
      return lv;
    }

    function noteStore(name, byteSize) {
      if (levelFor(name) === 0 && level !== 0) {
        storeStats.count += 1;
        storeStats.bytes += byteSize || 0;
      }
    }

    /**
     * 并发背压：在飞条目数达到并发上限时等待任一完成。
     * 只看 `inflight`（在跑条目），排队者不计入 —— 这是不自锁的前提。
     */
    async function waitForSlot() {
      while (inflight.size >= CONCURRENCY) {
        await Promise.race(inflight);
      }
    }

    /**
     * 条目写入的**公共前置**：非首条目先等首条目闸门，再取背压窗口。
     * 取窗口必须发生在闸门**之后**，否则窗口会被一堆等闸门的条目占住。
     */
    async function acquireWriteTurn(isFirst) {
      if (!isFirst) await firstEntryGate;
      await waitForSlot();
    }

    /** 放行首条目闸门（成功/失败都放行，否则其余条目会永久阻塞） */
    function releaseGate(isFirst) {
      if (isFirst) releaseFirstEntry();
    }

    return {
      /**
       * 添加内存条目（并发窗口内直接交给 vendor 压缩写入）
       */
      async add(name, data) {
        if (written.has(name)) return;
        written.add(name);
        const entryLevel = levelFor(name);
        /**
         * 字符串必须先编码。
         *
         * ⚠️ **实测踩过**（2026-09-27，本任务新增测试首轮即转红）：`new Uint8Array('abc')`
         * **不报错**，长度是 **0** —— 字符串被当成「无 length 的类数组」⇒ 写出一个**空条目**。
         * 后果是「包看着完整、条目名也在，内容却是空的」，且调用方与日志都无从察觉。
         * 生产路径（`transform.js` 的 `encodeJson` / `encodeText`）传的都是 Uint8Array，
         * 所以此前没暴露；这里显式收口，免得下一个调用方踩同一个坑。
         */
        const bytes = typeof data === 'string'
          ? textEncoder.encode(data)
          : new Uint8Array(data);
        noteStore(name, bytes.byteLength);
        const isFirst = claimFirst();
        return enqueue((async () => {
          try {
            await acquireWriteTurn(isFirst);
            await track(writer.add(name, new zip.Uint8ArrayReader(bytes), { level: entryLevel }));
          } finally {
            releaseGate(isFirst);
          }
        })(), name);
      },

      /**
       * 流式直通条目（pass-through 大文件零拷贝）
       *
       * 背压顺序**不可颠倒**：先过首条目闸门，再取并发窗口。原实现把窗口放在
       * `if (!firstEntryDone)` 之后，而 `convert()` 是同步紧凑投递，导致窗口形同虚设（Bug C）。
       */
      addLazy(name, openFn, byteSize = 0) {
        if (written.has(name)) return Promise.resolve();
        written.add(name);
        const entryLevel = levelFor(name);
        noteStore(name, byteSize);
        const isFirst = claimFirst();
        return enqueue((async () => {
          let writable = null;
          let addPromise = null;
          try {
            await acquireWriteTurn(isFirst);
            const stream = new TransformStream({}, { highWaterMark: 16 });
            writable = stream.writable;
            addPromise = writer.add(name, stream.readable, { level: entryLevel });
            /**
             * openFn 的三条失败路径都必须落到同一个收口：abort writable ⇒
             * readable 以错误结束 ⇒ `writer.add` 的 addPromise 拒绝。
             * 绝不让它悬挂成「条目永远写不完」的假完整包（实测 addPromise 永不 settle）。
             */
            const fail = (err) => {
              try { writable.abort(err); } catch { /* 已关闭则忽略 */ }
            };
            try {
              openFn((err, source) => {
                if (err) { fail(err); return; }
                if (!source) {
                  fail(new Error(`addLazy(${name}): openFn 未提供数据源`));
                  return;
                }
                try {
                  source.pipeTo(writable).catch(fail);
                } catch (pipeErr) {
                  fail(pipeErr);
                }
              });
            } catch (openErr) {
              fail(openErr);
            }
            await track(addPromise);
          } catch (err) {
            // openFn 同步抛错时 addPromise 可能尚未被 await：主动 abort 防悬挂，
            // 并显式接住其拒绝，避免未处理拒绝杀死进程；错误仍向外抛由 close() 汇总。
            if (writable) {
              try { writable.abort(err); } catch { /* 忽略 */ }
            }
            if (addPromise) await addPromise.catch(() => {});
            throw err;
          } finally {
            releaseGate(isFirst);
          }
        })(), name);
      },

      /**
       * 把**同源半成品** zip 的条目原样搬运进本 writer（真增量续传的搬运段）。
       *
       * 步骤与顺序都不可颠倒：
       * ① 先读源的**中央目录**取清单 —— vendor 的 `appendZip` **不回传**条目名，清单只能自己取；
       *    只读中央目录，不解压、不读数据流。**坏包/截断包在这一步就会抛错**，此时尚未写入任何字节。
       * ② 调 vendor `appendZip`。⚠️ **必须传 `zip.BlobReader` 实例**：实测（2026-09-28）传裸
       *    `Blob` / `Uint8Array` 会抛
       *    `TypeError: Cannot read properties of undefined (reading 'getReader')`。
       *    实测同时证明搬运是**字节级保持**的（`compressedSize` / `compressionMethod` / `crc32`
       *    逐条相等 ⇒ 零重压缩；读数见任务 `09-28-convert-true-incremental-resume` 的 `research/`）。
       * ③ **搬运后登记进 `written`**：否则后续 `add` / `addLazy` 对同名条目会走 `written.has`
       *    静默早返（见 `add` 内注释）⇒ 「重写」变成空操作 ⇒ 源已变时会**静默保留陈旧条目**。
       *    ⚠️ 正因如此，**同源校验必须发生在调用本方法之前**（`transform.js` 的预备遍历）。
       *
       * ⚠️ **回传的清单是「来自半成品」的唯一权威来源**，调用方的跳过门必须用它、**不得**改用
       * 「writer 是否已含该名字」：后者把「本轮已写过」也算进来，而**两个不同的源条目可能映射到
       * 同一个产物路径**（PT 目标下用户级 `extensions/<x>/**` 与第三方 `extensions/third-party/<x>/**`
       * 就是同一条产物路径 —— 2026-09-28 实测由此误跳过了 2 个用户级扩展条目）。
       *
       * 失败时本 writer 不可再用（第 ② 步可能已写入部分字节）：调用方必须**整体作废并重做**。
       *
       * @param {Blob|File|string} source 同源半成品
       * @returns {Promise<Array<{name:string, crc32:number|null, compressedSize:number|null}>>}
       */
      async appendFrom(source) {
        const entries = await readZipEntryManifest(source);
        await writer.appendZip(new zip.BlobReader(await toBlob(source)));
        for (const e of entries) written.add(e.name);
        return entries;
      },

      /**
       * 投递侧背压：等到「已受理但未完成」的条目数降到 `maxPending` 以下。
       *
       * 等 `pending`（含排队者）而非 `inflight`（只有在跑者）：本方法供上层在
       * **内存峰值敏感**处调用，若只等在跑者，队列里积压的条目仍会持续占内存。
       * `pending` 是 `inflight` 的超集 —— 每个被 track 的写入都发生在一个已 enqueue 的任务内。
       *
       * 为什么需要它（2026-09-26 实测，真源包 1602.7 MB / 8683 条）：
       * `convert()` 在紧凑的 `for await` 循环里**同步、不 await** 地投递全部条目，
       * 实测「在飞」峰值 **916 条**（窗口仅 8）。后果不是数据丢失（排队者不持有条目数据），
       * 而是**内存峰值被推到 6.2 GB**、GC 剧烈抖动、落盘走走停停
       * （吞吐反而更低：全量投递 182 s，而**分批投递只要 72.5 s**）。
       * ⇒ 让上层**周期性**调用本方法，把「在飞」压在窗口量级，是内存与吞吐的双赢。
       *
       * @param {number} [maxPending=CONCURRENCY] 允许积压的上限；传 0 即「全部落盘」
       *   （旧语义，`null-writer` 的 dryRun 路径等价于此）
       */
      waitForRoom: async (maxPending = CONCURRENCY) => {
        while (pending.size > maxPending) {
          // `catch` 是**行为等价**而非掩盖：条目写入失败本就在 `close()` 的
          // `Promise.allSettled([...pending])` 处汇合，这里若不吞掉，只是把错误
          // 提前抛到调用方，反而**新增**一个抛出点、改变既有错误传播形态。
          await Promise.race([...pending].map((p) => p.catch(() => {})));
        }
      },

      /**
       * Store 直存统计（命中已压缩扩展名绕过 deflate 的条目）
       * @returns {{count: number, bytes: number}}
       */
      getStoreStats: () => ({ ...storeStats }),

      /**
       * 实测已写入目的地的累计字节（含条目数据与中央目录，与最终 blob.size 同源）。
       * 仅 BlobWriter 形态支持；其余形态返回 -1（调用方按「不支持」回退估算）。
       * @returns {number} 累计字节数；不支持时 -1
       */
      getWritten: () => (counter ? counter.written() : -1),

      async close() {
        /* 中止过的 writer 不可再 close（2026-12-05 审计）。
           否则会产出「看着完整、实则缺条目」的包，把失败伪装成成功 ——
           这比直接报错危险得多：用户会拿这份产物去做后续覆盖恢复。 */
        if (aborted) {
          throw new Error('writer 已被中止，不得 close()（中止后不得产出产物）');
        }
        // 收齐**全部**未完成条目（含仍在排队的）再关闭 —— 只等 `inflight` 会漏掉排队者，
        // 产出「少了条目却看着完整」的包。收齐后中央目录才完整。
        // ⚠️ 绝不吞 rejected：任何条目写坏都必须**聚合失败条目名后抛错**，
        // 否则 writer.close() 会产出一个「看着完整、实则缺条目」的假完整包。
        const tasks = [...pending];
        const settled = await Promise.allSettled(tasks);
        const failed = [];
        settled.forEach((item, index) => {
          if (item.status === 'rejected') {
            const name = tasks[index].__entryName || '(未命名条目)';
            const reason = item.reason?.message || item.reason;
            failed.push(`${name}: ${reason}`);
          }
        });
        if (failed.length) {
          throw new Error(`zip 写入失败（${failed.length} 个条目）：\n${failed.join('\n')}`);
        }
        const result = await writer.close();
        if (isFilePath) {
          const fs = await import('node:fs/promises');
          await fs.writeFile(destination, result);
          return destination;
        }
        return destination;
      },

      /**
       * 中止并**彻底清理**（唯一中止出口）。
       *
       * 为什么必须补齐（2026-12-05 审计）：
       * 1. 旧实现只中止计数流 + 等在飞条目，**没有清空 `pending` / `inflight`** ——
       *    中止后若调用方（或后续误用）再调 `close()`，它会拿旧的 `pending` 快照
       *    再等一遍，并且**照常 `writer.close()`**，产出一个「看着完整、实则缺条目」
       *    的包。失败被伪装成成功是这条链上最危险的形态。
       * 2. 没有「已中止」标记 ⇒ 并发中止/关闭竞态下可能重复执行中止逻辑
       *    （二次 `counter.abort` 会抛，掩盖第一次的真实原因）。
       * 3. 排队中的 `addLazy` 持有 `openFn` 闭包（可能已打开文件/流）——
       *    不通知它们结束，引用会挂到 GC 才释放，大包上表现为内存迟迟不降。
       *
       * 现在：置标记 → 中止计数流 → 等在飞 settle（吞错，中止不报错）→ 清空登记。
       * 之后 `close()` 会因 `aborted` 直接抛，绝不再产出假完整包。
       */
      async abort(reason) {
        if (aborted) return;
        aborted = true;
        const cause = reason instanceof Error ? reason : new Error('writer aborted');
        // 计数流先中止：pipeTo 拒绝 → destination.abort(err)，原生 writer 收到中止
        if (counter) counter.abort(cause);
        // 等在飞条目 settle；这里**必须吞错** —— 中止路径自身不抛，
        // 否则会掩盖调用方真正的失败原因（例如磁盘满）。
        await Promise.allSettled([...pending].map((p) => p.catch(() => {})));
        // 清空登记：避免 close() 复用陈旧快照，也尽快释放排队条目的闭包引用
        pending.clear();
        inflight.clear();
        // 放行首条目闸门：任何仍在等闸门的任务必须立刻结束，否则悬空
        try { releaseFirstEntry(); } catch { /* 已放行 */ }
      },
    };
  },
};
