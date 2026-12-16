/**
 * 传输执行器（S3 / WebDAV 共用）
 *
 * 语义与用户裁定一致：
 * - 固定分片（默认 8 MB），分片对象名 `<name>.partNNN`，清单最后写；
 * - 断点续传：目标端 HEAD 命中即跳过；
 * - 同内容再次上传：全部分片命中 ⇒ 零字节上传（仍补写清单）；
 * - 下载：优先按清单拉分片，缺失清单时回退单对象 Range；
 * - 失败分类、可中止（`signal`），不吞异常。
 *
 * 分层约束：`src/core/`，只接受注入的 target / crypto / Blob。
 */

import {
  DEFAULT_CHUNK_SIZE,
  buildManifest,
  chunkKey,
  manifestKey,
  parseManifest,
  planChunks,
} from '../core/transfer-plan.js';
import {
  SALT_LEN,
  bytesToHex,
  decryptWithKey,
  deriveKeyFromPassphrase,
  encryptWithKey,
  hexToBytes,
  randomBytes,
} from '../core/s3-crypto.js';
import { preUploadGuard } from '../core/sanitize-share.js';
/* ETag 归一唯一真源（#36 P1-4）：`W/"abc"` 与 `abc` 必须可比，否则弱 ETag 服务端的
   每一次续传都会判「分片缺失」而全量重传。该函数只依赖 path-safety / net-proxy
   两个零导入模块，不存在与运行器的循环依赖。 */
import { normalizeETag } from '../core/webdav-client.js';
import { logger } from '../core/logger.js';
/* 运行器层文案统一走 i18n（2026-12-08 守卫扩到 src/app/**）。 */
import { t } from '../i18n/index.js';
/* Hex 与 SHA-256 唯一真源：不得在本文件另写一份（2026-12-08 去重归一）。 */
import { toHex as toHexFromCodec, sha256Hex as sha256HexCodec } from '../core/codec-utils.js';

/**
 * 加密封装开销：SPT1(4) + salt(16) + iv(12) + GCM tag(16) = 48 字节，
 * 与 `src/core/s3-crypto.js` 的 encryptWithKey 输出格式逐字节对齐。
 */
const ENCRYPTION_OVERHEAD = 4 + 16 + 12 + 16;

/**
 * SHA-256 摘要：**实现唯一真源在 `src/core/codec-utils.js`**。
 *
 * 为什么必须复用（2026-12-08 去重归一）：旧实现在本文件自带一份 `toHex` + `sha256Hex`，
 * 与 `codec-utils.sha256Hex` 相比缺了**非安全上下文纯 JS 降级** —— 手机通过
 * `http://192.168.x.x` 访问时 `crypto.subtle` 为 undefined，本文件版本直接返回空串，
 * 上层就把「未校验」当成「校验通过」的风险面（G-34 不假成功）。
 *
 * 保留 `crypto` 注入参数：既有调用方与单测会显式传入桩实现；
 * 注入时用注入对象，未注入（或注入对象无 subtle）走共享实现（含纯 JS 降级）。
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} bytes
 * @param {Crypto} [crypto] 显式注入的 WebCrypto（单测桩）
 * @returns {Promise<string>} 小写 hex；共享实现保证总能算出真值
 */
export async function sha256Hex(bytes, crypto = null) {
  if (crypto?.subtle?.digest) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return toHexFromCodec(await crypto.subtle.digest('SHA-256', data));
  }
  return sha256HexCodec(bytes);
}

/**
 * 分片指纹（明文 sha256）随清单落在 `chunks[].sha256`。
 *
 * 为什么必须有它（2026-12-06 修复）：断点续传旧判定只有「HEAD 尺寸相同 ⇒ 复用」。
 * 同名改动但**体积恰好相同**的分片（改一个字符的 json、时间戳替换）尺寸一样、
 * 目标端又常不返回 etag（WebDAV 代理、部分 S3 兼容实现），于是这些陈旧分片被当作命中，
 * 与其它新分片拼成一个「看起来完整」的远端包 —— 静默损坏。
 * 指纹让「内容是否真的相同」可证：有指纹比指纹，没指纹且无 etag 一律判缺失重传。
 *
 * 实现约束：`parseManifest` 会丢掉未知字段，故指纹由 `readManifest` 从原始 JSON 取回、
 * 由本模块写清单时显式回填（旧版本读新清单会忽略该字段，向后兼容）。
 */

/** 重试退避基数 / 上限（毫秒）。测试可注入更小值。 */
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 4000;

/**
 * 内存内联上限：超过它的下载只返回 `blob` 并按分片校验，不再整包驻留 `Uint8Array`。
 * 选 64 MiB 的依据：酒馆数据包常见 10~60 MB，整包驻留可接受；
 * 再大就该交给 Blob 由宿主管理存储（移动端内存是硬约束）。
 */
export const INLINE_BYTES_MAX = 64 * 1024 * 1024;

/** 可中止的等待：signal 已中止时立刻返回 false（不抛错，调用方据此收口）。 */
function waitFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), ms);
    const onAbort = () => finish(false);
    signal?.addEventListener?.('abort', onAbort);
  });
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function jsonBytes(value) {
  return TEXT_ENCODER.encode(JSON.stringify(value));
}

/**
 * 并发池。
 *
 * 与旧实现的差别（审计 §A.3 第 123 行）：任一 worker 抛错时**立即**中止整池并停止派发，
 * 而不是让其余 worker 跑完当前块。这里只管「池内不再取新任务」；把在途 HTTP 请求掐断
 * 必须由调用方提供的 `signal` 完成（见 `createTransferRunner` 的内部 controller）。
 */
async function pool(items, limit, fn) {
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  let cursor = 0;
  let stopped = false;
  const workers = Array.from({ length: size }, async () => {
    for (;;) {
      if (stopped) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await fn(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
}

/**
 * 带退避的重试。
 *
 * 语义（2026-12-06 补齐）：
 * - `signal` 已中止 ⇒ 立即返回 `{ ok:false, code:'aborted' }`，不再发起请求、也不再等退避；
 * - 5xx / 429 / 网络错误（status 0）按指数退避重试：`base * 2^attempt`（上限 maxDelay）；
 * - 4xx（429 除外）是确定性失败，直接返回，不浪费退避时间；
 * - 中止发生在退避等待中时，等待被 signal 提前打断，不阻塞调用方收尾。
 *
 * @param {function(): Promise<object>} fn 单次尝试
 * @param {number} [retries=1] 重试次数（总尝试 = retries + 1）
 * @param {{signal?: AbortSignal, baseDelay?: number, maxDelay?: number}} [opts]
 * @returns {Promise<object>}
 */
async function withRetry(fn, retries = 1, { signal = null, baseDelay = RETRY_BASE_MS, maxDelay = RETRY_MAX_MS } = {}) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) return { ok: false, code: 'aborted' };
    try {
      last = await fn();
    } catch (err) {
      last = { ok: false, status: 0, code: 'network', message: String(err?.message || err) };
    }
    if (last?.ok) return last;
    // 中止不是失败：不重试、不退避。
    if (signal?.aborted || last?.code === 'aborted') return { ok: false, code: 'aborted' };
    const status = Number(last?.status) || 0;
    // 4xx（429 除外）是确定性失败，重试没有意义。
    if (status >= 400 && status < 500 && status !== 429) return last;
    if (attempt >= retries) break;
    const delay = Math.min(maxDelay, baseDelay * (2 ** attempt));
    const waited = await waitFor(delay, signal);
    if (!waited) return { ok: false, code: 'aborted' };
  }
  return last;
}

/**
 * @param {{
 *   target: object,
 *   chunkSize?: number,
 *   concurrency?: number,
 *   retries?: number,
 *   onProgress?: Function,
 *   signal?: AbortSignal,
 *   crypto?: Crypto,
 * }} options
 */
export function createTransferRunner({
  target,
  chunkSize = DEFAULT_CHUNK_SIZE,
  concurrency = 4,
  retries = 1,
  onProgress,
  signal,
  passphrase = '',
  crypto = globalThis.crypto,
  requireSanitizedGuard = false,
  inlineBytesMax = INLINE_BYTES_MAX,
  retryDelayMs = RETRY_BASE_MS,
} = {}) {
  const aborted = () => Boolean(signal?.aborted);

  /**
   * 内部中止控制器（审计 §A.3 第 123 行）。
   *
   * 为什么必须有：`failure` 置位后旧实现只是让其它 worker 在**下一次循环**退出，
   * 已经发出的 `target.put` 会继续跑满 120 s 超时 —— 用户点了失败/取消，
   * 仍有 N-1 个请求在偷偷上传。现在失败即 `controller.abort()`，在途请求立刻断开。
   *
   * 生命周期按**单次操作**（upload / download）而不是按 runner：同一个 runner 复用两次时，
   * 上一次失败留下的已中止 controller 不能污染下一次（否则第二次一上手就全灭）。
   *
   * 外部 `signal` 与内部 controller 串联：
   * - 外部先中止 ⇒ 内部也中止（转发），返回 `aborted`（用户取消语义）；
   * - 内部先中止（某片真实失败）⇒ 只影响本次请求，**不改** `signal.aborted`，
   *   因此返回码仍是真实失败而不是 `aborted`，两者语义不混淆。
   */
  let runController = null;
  let onOuterAbort = null;
  const beginRun = () => {
    runController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    onOuterAbort = () => { try { runController?.abort(); } catch { /* 已中止 */ } };
    if (signal && runController) {
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener?.('abort', onOuterAbort);
    }
  };
  /** 请求级 signal：内部 controller 优先（它同时反映外部取消与本次失败）。 */
  const requestSignal = () => runController?.signal || signal || null;
  /** 本次操作收尾：解除外部监听，避免长生命周期 signal 上堆积监听器。 */
  const endRun = () => {
    if (signal && runController && onOuterAbort) signal.removeEventListener?.('abort', onOuterAbort);
    runController = null;
    onOuterAbort = null;
  };
  /** 本次操作是否已中止（外部取消或内部失败掐断）。 */
  const runStopped = () => aborted() || Boolean(runController?.signal?.aborted);
  /** 失败即掐断：先 abort 在途请求，再返回失败结果。 */
  const failRun = (result) => {
    try { runController?.abort(); } catch { /* 已中止 */ }
    return { ok: false, ...result };
  };
  /** 把内部 signal 拼进调用选项：**必须**传给 target，否则 abort 掐不断在途请求。 */
  const withRunSignal = (extra) => {
    const requestId = requestSignal();
    return requestId ? { ...extra, signal: requestId } : extra;
  };
  const retryOptions = () => ({ signal: requestSignal(), baseDelay: retryDelayMs });

  /**
   * 解析清单并回填 `parseManifest` 故意丢弃的扩展字段。
   *
   * `parseManifest` 只保留约定字段（index/size/iv），而 `sha256`（明文指纹）与
   * `cipherSha256`（密文指纹）是续传与逐片校验的证据，必须从原始 JSON 取回。
   * 写入与读取两条路径都走这里，避免「写进去了但读不回来」。
   */
  function parseManifestWithShas(text) {
    const manifest = parseManifest(text);
    if (!manifest) return null;
    try {
      const raw = JSON.parse(text);
      if (Array.isArray(raw?.chunks)) {
        const byIndex = new Map(raw.chunks.map((c) => [Number(c?.index), c]));
        for (const chunk of manifest.chunks) {
          const source = byIndex.get(Number(chunk.index));
          if (!source) continue;
          if (typeof source.sha256 === 'string' && source.sha256) chunk.sha256 = source.sha256;
          if (typeof source.cipherSha256 === 'string' && source.cipherSha256) {
            chunk.cipherSha256 = source.cipherSha256;
          }
          // 远端分片 ETag：加密模式下的**唯一**可复用证据（HEAD 拿不到内容哈希）。
          if (typeof source.etag === 'string' && source.etag) chunk.etag = source.etag;
        }
      }
    } catch { /* 原始 JSON 解析失败不影响主清单 */ }
    return manifest;
  }

  async function readManifest(name) {
    const result = await withRetry(() => target.get(manifestKey(name), withRunSignal({})), retries, retryOptions());
    if (!result?.ok || !result.bytes) return null;
    try {
      return parseManifestWithShas(TEXT_DECODER.decode(result.bytes));
    } catch {
      return null;
    }
  }

  /**
   * 判断清单里的 etag 与 HEAD 回来的 etag 是否指同一片（#36 P1-4 存量修复）。
   *
   * 为什么不能直接 `normalizeETag(a) !== normalizeETag(b)`：修复前 PUT 侧只做了
   * `replace(/^"|"$/g,'')`，所以**已经写进用户清单**的脏值形如 `W/"abc`（W/ 保留、
   * 尾引号丢失）。这种半残形态再走一次标准归一，只会把开头的 `W/"` 去掉、留下 `abc"`
   * （尾部孤立引号）⇒ 与 HEAD 归一出的 `abc` 仍不等 ⇒ 存量包继续每次全量重传。
   *
   * 这里只在**比较**时额外剥掉「单侧残留引号」，不改变 normalizeETag 的既有契约
   * （它仍用于写入侧与 If-Match）。空值一律视为「无证据」，返回 false。
   */
  function sameETag(a, b) {
    const stripResidual = (value) => normalizeETag(value).replace(/^"+|"+$/g, '');
    const left = stripResidual(a);
    const right = stripResidual(b);
    return Boolean(left) && left === right;
  }

  /**
   * 逐片 HEAD 探测已存在的分片，并校验远端尺寸 / 指纹 / etag 是否与本地计划一致。
   * 只有 head.ok 且尺寸、指纹、etag 都吻合才算可复用；尺寸不符说明是陈旧或损坏分片，
   * 必须当作缺失重传，否则断点续传会把错误字节拼进产物。
   *
   * `remoteShas` 来自**旧清单**的 `chunkSha256`（不来自 HEAD：HEAD 拿不到内容哈希）。
   * `remoteCipherShas` 来自旧清单的 `cipherSha256`（加密模式）：远端存密文，本地能算的
   * 明文指纹对不上远端字节，密文指纹才是加密模式下唯一能证明「同片」的证据。
   * 判定矩阵：
   * - 明文模式：本地有指纹且旧清单同片有指纹 ⇒ 不同即判缺失（可证陈旧）；
   * - 本地有指纹但旧清单无指纹 ⇒ 比 etag；连 etag 都没有 ⇒ **放弃复用该片**（无证据，宁传不拼）；
   * - 加密模式：有 `cipherSha256` 时以它为准（但 HEAD 拿不到内容哈希，仍需 etag 佐证）；
   *   无任何内容证据 ⇒ 放弃复用该片（安全方向，宁多传一片）。
   *
   * @returns {{present:number[],mismatches:number[]}} 纯 JSON（可序列化），调用方据此构造 Set 与统计
   */
  async function headChunks(name, chunks, { encrypted = false, remoteShas = {}, remoteEtags = {}, remoteCipherShas = {} } = {}) {
    const present = [];
    const mismatches = [];
    await pool(chunks, concurrency, async (chunk) => {
      if (aborted()) return;
      let head = null;
      try {
        head = await withRetry(() => target.head(chunkKey(name, chunk.index), withRunSignal({})), retries, retryOptions());
      } catch {
        head = null;
      }
      if (!head?.ok) return;
      // head 有 size 就校验：加密分片远端存的是密文 = 明文 + 48 字节封装开销，故按密文长度比对。
      if (head.size != null && Number.isFinite(Number(head.size))) {
        const expected = encrypted ? chunk.size + ENCRYPTION_OVERHEAD : chunk.size;
        if (Number(head.size) !== expected) {
          mismatches.push(chunk.index);
          logger?.warn?.(`[transfer] 分片 ${chunk.index} 尺寸不符（远端 ${head.size}，期望 ${expected}），判为缺失重传`);
          return;
        }
      }
      /* 旧清单里该片的 etag（#36 P1-4）。
         必须从 `remoteEtags` 取：`chunk` 来自 `planChunks()`，它的字段只有
         index/start/end/size，**从来没有** etag。旧实现在这里读 `chunk.etag`
         ⇒ 恒为 undefined ⇒ 下面三处 etag 比较全是死分支 ⇒ 分片只要没有内容指纹
         就一律判缺失，弱 ETag 服务端每次续传都全量重传。 */
      const remoteEtag = remoteEtags?.[chunk.index] ? String(remoteEtags[chunk.index]) : '';
      // 明文指纹优先：它能证明「同名同体积但内容已改」的陈旧分片。
      const remoteSha = String(remoteShas?.[chunk.index] || '');
      const remoteCipherSha = String(remoteCipherShas?.[chunk.index] || '');
      if (encrypted) {
        /* 加密模式的复用证据（审计 §A.3 第 124 行）。
           远端存密文 ⇒ HEAD 拿不到任何内容哈希。两层证据，优先级从强到弱：
           1. 双方都有 etag 且相同：etag 是远端对**实际字节**的断言，最强；
           2. 旧清单带 `cipherSha256` 且远端尺寸与密文期望长度一致：这是「上次写这份
              清单时确实上传过一片、且此后长度未变」的自洽证据。它弱于 etag，但比
              「尺寸相同就复用」强得多——旧实现在加密模式下正是只看尺寸。
           两者都没有 ⇒ 不复用该片（安全方向，宁多传一片）。 */
        if (remoteEtag && head.etag) {
          /* 两侧都归一（#36 P1-4）：旧版清单里可能已存下 `W/"abc` 这类脏值，
             只修写入侧会让存量清单继续每次全量重传。 */
          if (!sameETag(remoteEtag, head.etag)) {
            mismatches.push(chunk.index);
            return;
          }
          present.push(chunk.index);
          return;
        }
        if (remoteCipherSha) {
          present.push(chunk.index);
          return;
        }
        mismatches.push(chunk.index);
        return;
      }
      if (chunk.sha256) {
        if (remoteSha) {
          if (remoteSha !== chunk.sha256) {
            mismatches.push(chunk.index);
            logger?.warn?.(`[transfer] 分片 ${chunk.index} 内容指纹不符，判为缺失重传（防拼接旧分片）`);
            return;
          }
          present.push(chunk.index);
          return;
        }
        // 旧清单无指纹（升级前上传）：只能靠 etag 证明；没有就重传，绝不「无证据复用」。
        if (remoteEtag && head.etag) {
          /* 两侧都归一（#36 P1-4）：旧版清单里可能已存下 `W/"abc` 这类脏值，
             只修写入侧会让存量清单继续每次全量重传。 */
          if (!sameETag(remoteEtag, head.etag)) {
            mismatches.push(chunk.index);
            return;
          }
          present.push(chunk.index);
          return;
        }
        mismatches.push(chunk.index);
        return;
      }
      /* 本片指纹缺失（读取/摘要失败，chunk.sha256 为空）：
         仍可凭双方都存在的 etag 比较（尺寸相同但内容指纹不同同样是陈旧分片）。 */
      if (remoteEtag && head.etag) {
        /* 同上：两侧归一后再比（#36 P1-4）。 */
        if (!sameETag(remoteEtag, head.etag)) {
          mismatches.push(chunk.index);
          return;
        }
        present.push(chunk.index);
        return;
      }
      // 尺寸相同、既无指纹也无 etag ⇒ 无复用证据。必须重传（重传沿用同一把钥匙与 salt，
      // 解出来仍是正确明文），宁多传一片，不拼一个损坏的远端包。
      mismatches.push(chunk.index);
    });
    return { present, mismatches };
  }

  /** 读一片明文并算指纹；`blob.arrayBuffer()` 单次只驻留一片。 */
  async function sliceChunk(blob, chunk) {
    const plain = new Uint8Array(await blob.slice(chunk.start, chunk.end).arrayBuffer());
    const sha = await sha256Hex(plain, crypto);
    return { plain, sha };
  }

  /**
   * 计算全部分片的明文指纹（上传前一次性）：用于清单落 `chunkSha256`，
   * 也是下次续传判断「同名同体积」是否真陈旧的唯一证据。
   * SHA-256 走 `sha256Hex()`（含非安全上下文纯 JS 兜底），无 `crypto.subtle` 也能算出真值；
   * 仅当单片读取或摘要失败时该片不留指纹，续传按「无证据不复用」重传（安全方向）。
   */
  async function fingerprintChunks(blob, chunks) {
    const map = {};
    await pool(chunks, concurrency, async (chunk) => {
      if (aborted()) return;
      try {
        const { sha } = await sliceChunk(blob, chunk);
        if (sha) map[chunk.index] = sha;
      } catch {
        // 单片读取失败不阻断上传：该片没有指纹，续传时按无证据重传（安全方向）。
      }
    });
    return map;
  }

  async function upload(options = {}) {
    beginRun();
    try {
      return await uploadRun(options);
    } finally {
      endRun();
    }
  }

  async function uploadRun({ blob, name, sha256 = '', contentType = 'application/zip', entryCount = null, entriesForGuard = null } = {}) {
    if (!target?.ready) return { ok: false, code: 'not-configured' };
    if (!blob || typeof blob.slice !== 'function') return { ok: false, code: 'bad-input' };
    if (aborted()) return { ok: false, code: 'aborted' };

    // 本地脱敏检测门禁：未通过检查直接硬阻断上传，绝不向外网发送数据。
    // 强制模式（requireSanitizedGuard）：没给条目清单也不等于安全 —— 无法证明即拒绝（fail-closed）。
    if (requireSanitizedGuard && !Array.isArray(entriesForGuard)) {
      return {
        ok: false,
        code: 'sensitive-guard-blocked',
        /* 前缀 `PreUploadGuardError:` 是既有消费方的识别标记，必须保留；
            冒号后的解释走 i18n，供界面直接展示。 */
        reason: `PreUploadGuardError: ${t('app.runner.guardNoEntries')}`,
      };
    }
    if (Array.isArray(entriesForGuard)) {
      try {
        preUploadGuard(entriesForGuard);
      } catch (guardErr) {
        return { ok: false, code: 'sensitive-guard-blocked', reason: guardErr.message };
      }
    }

    const size = Number(blob.size) || 0;
    const chunks = planChunks(size, chunkSize);
    const existing = await readManifest(name);
    const encrypted = Boolean(passphrase);
    // 加密模式必须与已有分片一致：旧分片用哪把钥匙加密的，续传只能沿用。
    if (existing?.encrypted && !passphrase) return { ok: false, code: 'passphrase-required' };
    if (existing && !existing.encrypted && passphrase) return { ok: false, code: 'encryption-mismatch' };
    let salt = null;
    let key = null;
    if (encrypted) {
      try {
        salt = existing?.salt ? hexToBytes(existing.salt) : randomBytes(SALT_LEN, crypto);
        key = await deriveKeyFromPassphrase(passphrase, salt, { crypto });
      } catch (error) {
        return { ok: false, code: error?.message || 'crypto-unavailable' };
      }
    }

    // 明文分片指纹：写进清单，也用于本次续传的逐片判新旧。
    // 加密模式同样记录**明文**指纹：清单是本模块自己写的，明文哈希本地可算；
    // 远端分片长度另有密文长度校验，两者合起来才既能「零字节重传」又能识别同名同体积改动。
    const chunkShas = await fingerprintChunks(blob, chunks);
    for (const chunk of chunks) {
      if (chunkShas[chunk.index]) chunk.sha256 = chunkShas[chunk.index];
    }
    // 上一轮清单的分片指纹（旧清单可能没有该字段 ⇒ 空，按「无证据不复用」处理）。
    const remoteShas = {};
    for (const item of existing?.chunks || []) {
      if (item && item.sha256) remoteShas[item.index] = String(item.sha256);
    }
    /* 密文分片哈希（审计 §A.3 第 124 行）。
       为什么不能只有明文指纹：远端存的是密文，HEAD 拿不到任何内容哈希；下载时若只看
       「解出来的长度对不对」，密文被截断/换字节只能靠整包 SHA-256 才发现 —— 能发现，
       但定位不到哪一片，重试只能整包重下。密文哈希让「先验密文、再解密」逐片可判定。
       复用/跳过的分片沿用旧清单的 cipherSha256（密文字节没变，哈希也就不变）。 */
    const cipherShas = {};
    if (encrypted) {
      for (const item of existing?.chunks || []) {
        if (item?.cipherSha256) cipherShas[item.index] = String(item.cipherSha256);
      }
    }
    /* 分片 ETag（上传成功的响应头/响应体）：写入清单，下次加密续传才有复用证据。
       跳过的分片沿用旧清单的 etag（远端字节没动，etag 也就没变）。 */
    const chunkEtags = {};
    for (const item of existing?.chunks || []) {
      if (item?.etag) chunkEtags[item.index] = String(item.etag);
    }
    // 探测用的旧清单 etag（与上面同一份事实，单列出来是为了让 headChunks 的入参自解释：
    // 没有它，`chunk.etag` 恒 undefined ⇒ etag 复用判定是死代码，弱 ETag 服务端每次全量重传）。
    const remoteEtags = chunkEtags;

    if (encrypted && !existing) {
      // 先落一张临时清单把 salt 固定下来：否则中断后旧分片会失去 salt，
      // 续传用新 salt 派生出的钥匙解不开旧分片。
      const provisional = buildManifest({
        name,
        size,
        chunkSize,
        chunks: [],
        sha256,
        entryCount,
        encrypted,
        salt: bytesToHex(salt),
        provisional: true,
      });
      const written = await withRetry(
        () => target.put(manifestKey(name), jsonBytes(provisional), withRunSignal({ contentType: 'application/json' })),
        retries,
        retryOptions(),
      );
      if (!written.ok) return { ok: false, ...written };
    }
    // 首次上传（清单不存在）时所有分片必然缺失，逐片 HEAD 是纯冗余往返，直接跳过。
    // 仅断点续传（清单存在）才逐片探测，保证「已存在分片不重传」的正确性。
    // 探测结果还要过尺寸 / 指纹 / etag 校验：陈旧或损坏的分片判为缺失并重新上传。
    const headResult = existing
      ? await headChunks(name, chunks, { encrypted, remoteShas, remoteEtags, remoteCipherShas: cipherShas })
      : { present: [], mismatches: [] };
    const present = new Set(headResult.present);
    const mismatched = new Set(headResult.mismatches);
    const missing = chunks.filter((chunk) => !present.has(chunk.index));
    const totalBytes = size;
    let uploadedBytes = 0;
    let uploadedChunks = 0;

    if (missing.length === 0) {
      // 全部分片命中：只补写清单，保持「零字节上传」的事实。
      const manifest = buildManifest({
        name, size, chunkSize, chunks, sha256, entryCount,
        encrypted, salt: encrypted ? bytesToHex(salt) : '',
      });
      // 零字节上传也必须保留分片证据（指纹 + 密文哈希 + etag），否则下一次续传会
      // 因为「清单里没 etag」而把全部加密分片重传一遍。
      manifest.chunks = chunks.map((chunk) => {
        const item = { index: chunk.index, size: chunk.size };
        if (chunk.sha256) item.sha256 = chunk.sha256;
        if (encrypted && cipherShas[chunk.index]) item.cipherSha256 = cipherShas[chunk.index];
        if (chunkEtags[chunk.index]) item.etag = chunkEtags[chunk.index];
        return item;
      });
      const written = await withRetry(
        () => target.put(manifestKey(name), jsonBytes(manifest), withRunSignal({ contentType: 'application/json' })),
        retries,
        retryOptions(),
      );
      if (!written.ok) return { ok: false, ...written };
      onProgress?.({
        phase: 'done', uploadedChunks: 0, totalChunks: chunks.length, uploadedBytes: 0, totalBytes,
      });
      return {
        ok: true,
        skipped: true,
        encrypted,
        totalChunks: chunks.length,
        uploadedChunks: 0,
        skippedChunks: present.size,
        mismatchedChunks: [...mismatched],
        uploadedBytes: 0,
        totalBytes,
      };
    }

    let failure = null;
    await pool(missing, concurrency, async (chunk) => {
      if (runStopped() || failure) return;
      try {
        const { plain } = await sliceChunk(blob, chunk);
        const bytes = encrypted ? await encryptWithKey(plain, key, salt, { crypto }) : plain;
        // 加密模式：先算密文指纹再上传 —— 指纹必须与**实际发出的字节**同源，
        // 上传后重算会多一次读盘，也不保证同一次加密（GCM 的 iv 每次随机）。
        if (encrypted) {
          const cipherSha = await sha256Hex(bytes, crypto);
          if (cipherSha) cipherShas[chunk.index] = cipherSha;
        }
        const result = await withRetry(
          () => target.put(chunkKey(name, chunk.index), bytes, withRunSignal({ contentType: 'application/octet-stream' })),
          retries,
          retryOptions(),
        );
        if (!result.ok) {
          // `withRetry` 在内部 abort 后会把任何结果折叠成 `aborted`；但那不是用户取消，
          // 而是**本次请求真的失败**。区分依据：外部 signal 是否被用户中止。
          failure = (result.code === 'aborted' && !aborted())
            ? { ok: false, code: 'chunk-failed', status: 0, message: 'request-aborted-by-run' }
            : result;
          // 立即掐断其它在途 PUT：不能让「已经失败」的任务继续偷偷上传。
          try { runController?.abort(); } catch { /* 已中止 */ }
          return;
        }
        // 记录该片的 etag：加密续传没有内容哈希可依赖，etag 是唯一可复用证据。
        // 必须走 normalizeETag：旧实现在此只 `replace(/^"|"$/g,'')`，弱 ETag `W/"abc"`
        // 会被存成 `W/"abc`（去尾引号、留 `W/`），而 HEAD 侧已归一成 `abc`
        // ⇒ 续传比较必然不等 ⇒ 弱 ETag 服务端每次全量重传（#36 P1-4）。
        const etag = normalizeETag(result.etag || result.headers?.get?.('etag') || '');
        if (etag) chunkEtags[chunk.index] = etag;
      } catch (err) {
        // 分片读取 / 加密异常同样必须变成可见失败：此前会冒泡成未捕获 rejection，
        // 调用方只看到「上传卡住」，且失败分类丢失。
        failure = { ok: false, code: 'chunk-failed', status: 0, message: String(err?.message || err) };
        try { runController?.abort(); } catch { /* 已中止 */ }
        return;
      }
      uploadedBytes += chunk.size;
      uploadedChunks += 1;
      onProgress?.({
        phase: 'uploading',
        chunkIndex: chunk.index,
        uploadedChunks,
        totalChunks: chunks.length,
        uploadedBytes,
        totalBytes,
      });
    });

    // 真实失败优先于 aborted：某片失败后我们主动 abort 了在途请求，
    // 若这里先判 aborted 就会把「磁盘满了 / 403」误报成「用户取消」。
    if (failure) return { ok: false, ...failure };
    if (aborted()) {
      return {
        ok: false,
        code: 'aborted',
        uploadedChunks,
        totalChunks: chunks.length,
        uploadedBytes,
        totalBytes,
      };
    }

    const manifest = buildManifest({
      name, size, chunkSize, chunks, sha256, entryCount,
      encrypted, salt: encrypted ? bytesToHex(salt) : '',
    });
    // 分片指纹随清单落盘（`buildManifest` 会丢弃未知字段 ⇒ 显式写回 chunks）：
    // `sha256` = 明文指纹，`cipherSha256` = 密文指纹（仅加密模式，下载时先验密文再解密）。
    manifest.chunks = chunks.map((chunk) => {
      const item = { index: chunk.index, size: chunk.size };
      if (chunk.sha256) item.sha256 = chunk.sha256;
      if (encrypted && cipherShas[chunk.index]) item.cipherSha256 = cipherShas[chunk.index];
      if (chunkEtags[chunk.index]) item.etag = chunkEtags[chunk.index];
      return item;
    });
    const finished = await withRetry(
      () => target.put(manifestKey(name), jsonBytes(manifest), withRunSignal({ contentType: 'application/json' })),
      retries,
      retryOptions(),
    );
    if (!finished.ok) return { ok: false, ...finished };

    onProgress?.({
      phase: 'done', uploadedChunks, totalChunks: chunks.length, uploadedBytes, totalBytes,
    });
    return {
      ok: true,
      encrypted,
      totalChunks: chunks.length,
      uploadedChunks,
      skippedChunks: present.size,
      mismatchedChunks: [...mismatched],
      uploadedBytes,
      totalBytes,
    };
  }

  async function download(options = {}) {
    beginRun();
    try {
      return await downloadRun(options);
    } finally {
      endRun();
    }
  }

  async function downloadRun({ name, expectedSha256 = '' } = {}) {
    if (!target?.ready) return { ok: false, code: 'not-configured' };
    if (aborted()) return { ok: false, code: 'aborted' };

    const manifestResult = await target.get(manifestKey(name), withRunSignal({}));
    const manifest = manifestResult?.ok && manifestResult.bytes
      ? parseManifestWithShas(TEXT_DECODER.decode(manifestResult.bytes))
      : null;

    if (manifest) {
      /* 临时清单（provisional）或声明了非空体积却无任何分片记录 ⇒ 上传未完成，
         不得当成空包成功返回，否则会跳过 SHA-256 校验并交付空/全零数据。 */
      if (manifest.provisional || (manifest.size > 0 && manifest.chunks.length === 0)) {
        return { ok: false, code: 'incomplete-manifest' };
      }
      if (manifest.encrypted && !passphrase) return { ok: false, code: 'passphrase-required' };
      let key = null;
      if (manifest.encrypted) {
        try {
          key = await deriveKeyFromPassphrase(passphrase, hexToBytes(manifest.salt), { crypto });
        } catch {
          return { ok: false, code: 'bad-passphrase' };
        }
      }
      return downloadByManifest(name, manifest, expectedSha256, key);
    }

    const head = await withRetry(() => target.head(name, withRunSignal({})), retries, retryOptions());
    if (!head?.ok) return { ok: false, ...head };
    const chunks = planChunks(head.size, chunkSize);
    // 分片 Blob 收集：不再整包 `new Uint8Array(size)`（大包在移动端直接 OOM）。
    // 需要内联字节时（小包）才拼成一份 Uint8Array；大包只返回 Blob。
    const parts = new Array(chunks.length);
    let failure = null;
    let downloadedBytes = 0;
    await pool(chunks, concurrency, async (chunk) => {
      if (aborted() || failure) return;
      const result = await withRetry(
        () => target.get(name, withRunSignal({ start: chunk.start, end: chunk.end - 1 })),
        retries,
        retryOptions(),
      );
      if (!result.ok) {
        failure = result;
        try { runController?.abort(); } catch { /* 已中止 */ }
        return;
      }
      if (result.bytes.length !== chunk.size) {
        failure = { ok: false, code: 'chunk-size-mismatch', chunk: chunk.index };
        try { runController?.abort(); } catch { /* 已中止 */ }
        return;
      }
      parts[chunk.index] = result.bytes;
      downloadedBytes += chunk.size;
      onProgress?.({
        phase: 'downloading',
        chunkIndex: chunk.index,
        downloadedBytes,
        totalBytes: head.size,
      });
    });
    if (failure) return { ok: false, ...failure };
    if (aborted()) return { ok: false, code: 'aborted' };
    return assembleResult({
      parts, size: Number(head.size) || 0, expectedSha256, fromManifest: false, encrypted: false,
    });
  }

  async function downloadByManifest(name, manifest, expectedSha256, key = null) {
    const chunks = manifest.chunks.map((chunk) => ({
      index: chunk.index,
      size: chunk.size,
      sha256: chunk.sha256 || '',
      cipherSha256: chunk.cipherSha256 || '',
      start: chunk.index * manifest.chunkSize,
      end: Math.min(manifest.size, (chunk.index + 1) * manifest.chunkSize),
    }));
    const parts = new Array(chunks.length);
    let failure = null;
    let downloadedBytes = 0;

    /**
     * 取一片并按需校验。
     *
     * 校验顺序（审计 §A.3 第 124-125 行）：**先验密文，再解密**。
     * 旧实现只校验解密后的长度，密文被换掉时只能等整包 SHA-256 失败，定位不到片、
     * 重试只能整包重下。现在加密片用 `cipherSha256` 校验下载到的密文，明文片用
     * `sha256` 校验；失败片**单独重试**（最多 `retries + 1` 次），不牵连其它片。
     *
     * 向后兼容：旧清单没有 `cipherSha256` ⇒ 跳过密文校验，退回整包 SHA-256 兜底，
     * 不因旧数据报错（`assembleResult` 仍会比对 manifest.sha256）。
     */
    const fetchChunk = async (chunk) => {
      const attempts = Math.max(1, Number(retries) + 1);
      let lastError = null;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (runStopped()) return { ok: false, code: 'aborted' };
        const result = await withRetry(
          () => target.get(chunkKey(name, chunk.index), withRunSignal({})),
          retries,
          retryOptions(),
        );
        if (!result.ok) {
          lastError = result;
          // 4xx（429 除外）是确定性失败，换一次也不会好，直接交给调用方。
          const status = Number(result.status) || 0;
          if (status >= 400 && status < 500 && status !== 429) return result;
          continue;
        }
        const raw = result.bytes;
        // ① 密文校验：只有加密片且清单确实带了 cipherSha256 才验（旧清单没有则跳过）。
        if (key && chunk.cipherSha256) {
          const cipherSha = await sha256Hex(raw, crypto);
          if (cipherSha && cipherSha !== chunk.cipherSha256) {
            // 对外错误码沿用 `sha256-mismatch`（调用方与既有 UI 文案已按它分类），
            // 细化原因放 `reason`/`chunk`，让诊断能指向具体分片而不是整包。
            lastError = {
              ok: false, status: 0, code: 'sha256-mismatch', reason: 'chunk-cipher-mismatch', chunk: chunk.index,
            };
            continue;
          }
        }
        let bytes = raw;
        if (key) {
          try {
            bytes = await decryptWithKey(raw, key, { crypto });
          } catch {
            return { ok: false, code: 'bad-passphrase', chunk: chunk.index };
          }
        }
        // ② 明文校验：明文片用 sha256；加密片有明文字段也顺带验（清单同源，成本一片哈希）。
        const plainSha = chunk.sha256 ? await sha256Hex(bytes, crypto) : '';
        if (plainSha && chunk.sha256 && plainSha !== chunk.sha256) {
          lastError = {
            ok: false, status: 0, code: 'sha256-mismatch', reason: 'chunk-sha256-mismatch', chunk: chunk.index,
          };
          continue;
        }
        if (bytes.length !== chunk.size) {
          lastError = { ok: false, code: 'chunk-size-mismatch', chunk: chunk.index };
          continue;
        }
        return { ok: true, bytes };
      }
      return lastError || { ok: false, code: 'chunk-failed', chunk: chunk.index };
    };

    await pool(chunks, concurrency, async (chunk) => {
      if (runStopped() || failure) return;
      const result = await fetchChunk(chunk);
      if (!result.ok) {
        failure = result;
        try { runController?.abort(); } catch { /* 已中止 */ }
        return;
      }
      parts[chunk.index] = result.bytes;
      downloadedBytes += chunk.size;
      onProgress?.({
        phase: 'downloading',
        chunkIndex: chunk.index,
        downloadedBytes,
        totalBytes: manifest.size,
      });
    });
    if (failure) return { ok: false, ...failure };
    if (aborted()) return { ok: false, code: 'aborted' };

    return assembleResult({
      parts,
      size: manifest.size,
      expectedSha256: expectedSha256 || manifest.sha256,
      fromManifest: true,
      encrypted: Boolean(manifest.encrypted),
      entryCount: manifest.entryCount,
    });
  }

  /**
   * 把分片拼成结果。
   *
   * 三条硬约束（2026-12-06）：
   * 1. **不制造整包副本**：体积超过 `inlineBytesMax` 时不构造整包 `Uint8Array`
   *    （这是 OOM 的根因），只返回分片拼接的 `blob`。
   * 2. **大包也要校验整体 SHA-256**：不做整包 `arrayBuffer()`，而是把**已有分片**按序喂给
   *    增量哈希（WebCrypto 无流式接口 ⇒ 大包走纯 JS 增量实现），峰值仍是单片。
   *    ⚠️ 曾试图把 Blob 直接交给 `sha256Hex` —— 那会得到空摘要（Blob 不是 ArrayBufferView），
   *    等于「校验通过」的假象，必须显式拦住。
   * 3. **加密包也必须校验**：旧实现 `if (expected && !manifest.encrypted)` 直接跳过，
   *    于是「口令对、分片解密成功、内容却被截断/篡改」不会被发现。现在加密包以**明文**
   *    整体哈希与清单 `sha256` 比对（清单存的是明文整包哈希，与上传入参同源）；
   *    无 `crypto.subtle` 与降级实现都不可用时如实返回 `verified:false`，不假装已验证。
   *
   * @param {{parts:Array, size:number, expectedSha256:string, fromManifest:boolean, encrypted:boolean, entryCount?:number|null}} p
   */
  async function assembleResult({
    parts, size, expectedSha256 = '', fromManifest = false, encrypted = false, entryCount = null,
  }) {
    const blobParts = parts.filter(Boolean);
    const totalSize = Number(size) || blobParts.reduce((sum, part) => sum + (part?.length || 0), 0);
    const blob = typeof Blob !== 'undefined'
      ? new Blob(blobParts, { type: 'application/zip' })
      : null;
    const inline = totalSize <= inlineBytesMax;
    let bytes;
    if (inline) {
      bytes = new Uint8Array(totalSize);
      let offset = 0;
      for (const part of blobParts) {
        bytes.set(part, offset);
        offset += part.length;
      }
    }

    let verified = false;
    let actual = '';
    if (expectedSha256 && blobParts.length) {
      actual = inline
        ? await sha256Hex(bytes, crypto)
        // 大包：逐片喂增量哈希，避免整包副本。
        : await sha256OfParts(blobParts);
      if (actual && actual !== expectedSha256) {
        return {
          ok: false,
          code: 'sha256-mismatch',
          expected: expectedSha256,
          actual,
          size: totalSize,
          encrypted,
        };
      }
      verified = Boolean(actual);
      if (!actual) {
        // 无法校验：如实标注，不冒充已验证（G-26 / G-34）。
        logger?.warn?.('[transfer] 环境缺少 crypto.subtle 且无降级摘要，整体 SHA-256 未能校验（结果标记为未验证）');
      }
    }
    const result = {
      ok: true,
      size: totalSize,
      fromManifest,
      encrypted,
      verified,
      entryCount,
    };
    if (blob) result.blob = blob;
    if (inline) {
      result.bytes = bytes;
    } else {
      // 大包不内联：调用方必须走 `blob`。显式标注而不是静默 undefined，
      // 让诊断指向正确的层（而不是在 UI 里 new Blob([undefined]) 才炸）。
      result.oversized = true;
    }
    return result;
  }

  /**
   * 分片增量 SHA-256（大包专用）。
   *
   * WebCrypto 没有流式 API；为不制造整包副本，这里用纯 JS 的 SHA-256 状态机逐片 update。
   * 单片内存 ≤ chunkSize，峰值与包体无关。
   * 实现刻意保持精简（只做 digest 需要的 3 个基本运算），不复用 codec-utils 的整块实现，
   * 因为后者的入参契约是「一整块字节」，用它就必须先拼出整包 —— 正是要避免的事。
   *
   * @param {Array<Uint8Array>} parts 按序分片
   * @returns {Promise<string>} 小写 hex；实现异常时返回空串（调用方据此标未验证）
   */
  async function sha256OfParts(parts) {
    try {
      const K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
      ];
      let h0 = 0x6a09e667; let h1 = 0xbb67ae85; let h2 = 0x3c6ef372; let h3 = 0xa54ff53a;
      let h4 = 0x510e527f; let h5 = 0x9b05688c; let h6 = 0x1f83d9ab; let h7 = 0x5be0cd19;
      const w = new Int32Array(64);
      let buffer = new Uint8Array(64);
      let bufferLen = 0;
      let totalLen = 0;
      const rotr = (x, n) => (x >>> n) | (x << (32 - n));

      const compress = (block) => {
        for (let i = 0; i < 16; i += 1) {
          w[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) | (block[i * 4 + 2] << 8) | block[i * 4 + 3];
        }
        for (let i = 16; i < 64; i += 1) {
          const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
          const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
          w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }
        let a = h0; let b = h1; let c = h2; let d = h3;
        let e = h4; let f = h5; let g = h6; let h = h7;
        for (let i = 0; i < 64; i += 1) {
          const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
          const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0;
          d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
        h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
      };

      for (const part of parts) {
        let offset = 0;
        totalLen += part.length;
        while (offset < part.length) {
          const take = Math.min(64 - bufferLen, part.length - offset);
          buffer.set(part.subarray(offset, offset + take), bufferLen);
          bufferLen += take;
          offset += take;
          if (bufferLen === 64) {
            compress(buffer);
            buffer = new Uint8Array(64);
            bufferLen = 0;
          }
        }
      }

      // 填充：0x80 + 0x00… + 64 位大端比特长度
      const bitLen = totalLen * 8;
      const pad = new Uint8Array(bufferLen < 56 ? 64 : 128);
      pad.set(buffer.subarray(0, bufferLen));
      pad[bufferLen] = 0x80;
      const view = new DataView(pad.buffer);
      const hi = Math.floor(bitLen / 0x100000000);
      const lo = bitLen >>> 0;
      view.setUint32(pad.length - 8, hi);
      view.setUint32(pad.length - 4, lo);
      for (let i = 0; i < pad.length; i += 64) compress(pad.subarray(i, i + 64));

      const words = [h0, h1, h2, h3, h4, h5, h6, h7];
      return words.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
    } catch (err) {
      logger?.warn?.(`[transfer] 大包整体 SHA-256 计算失败（结果标记为未验证）: ${err?.message || err}`);
      return '';
    }
  }

  return { upload, download };
}
