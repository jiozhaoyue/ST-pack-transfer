/**
 * S3 兼容对象存储客户端（AWS SigV4）。
 *
 * 纯逻辑 + 注入 `fetch` / `crypto`，浏览器与 Node 共用，可单测。
 * 不依赖任何后端：插件直连对象存储；凭据只留在本机浏览器。
 */

/**
 * `listObjects` 的默认翻页上限（约 100 万对象）。
 *
 * 为什么导出：这是**契约常量**，既有「默认上限必须 ≥ 1000 页」的回归断言，
 * 若测试只能通过真跑 1000 页来证明默认值，单次用例就要跑满 1000 次 mock IO
 * （2026-12-08 全量实测：该用例稳定超时 5s，而功能本身 1.1s 就能走完）。
 * 导出后测试可直接读常量做语义断言，再用小页数验证「真的会翻页且不静默截断」，
 * 语义强度不变、耗时从秒级降到毫秒级。
 */
export const DEFAULT_MAX_PAGES = 1000;

const ALGORITHM = 'AWS4-HMAC-SHA256';

import { sanitizeRelativePath } from './path-safety.js';
/* Hex 唯一真源：SigV4 的每一步编码都必须与全仓同一份实现逐字符一致。 */
import { toHex, sha256Hex as sha256HexShared } from './codec-utils.js';
/* 请求级超时唯一真源（含「签名阶段也算超时」的整段竞速）。 */
import { withTimeout } from './async-utils.js';

/** URI 编码：S3 要求保留 '/' 的路径分段编码，并先做段级净化（防 `..` 穿越）。 */
export function encodeSegment(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}
export function encodePath(path) {
  const raw = String(path ?? '');
  const clean = sanitizeRelativePath(raw);
  const lead = raw.startsWith('/') ? '/' : '';
  const body = clean.split('/').filter(Boolean).map(encodeSegment).join('/');
  return lead + body;
}

/** 前缀去掉首尾斜杠与反斜杠；其它保持原样。 */
export function normalizePrefix(prefix) {
  return String(prefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** 拼接对象 key；前缀为空时直接用文件名。 */
export function objectKey(prefix, name) {
  const p = normalizePrefix(prefix);
  return p ? `${p}/${name}` : String(name);
}

/** `2026-11-05T10:20:30.000Z` → `{ amz:'20261105T102030Z', day:'20261105' }`。 */
export function amzDates(date = new Date()) {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amz: iso, day: iso.slice(0, 8) };
}

/**
 * SHA-256（SigV4 用）：**Hex 实现与降级策略统一来自 `codec-utils.js`**。
 *
 * 保留注入 `crypto`：SigV4 的签名链路必须使用调用方给定的 WebCrypto（单测桩、
 * 宿主注入）。注入对象可用时走原生摘要，否则交给共享实现（含纯 JS 降级），
 * 不再在本文件维护第二套 hex 编码。
 */
async function sha256Hex(crypto, data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (crypto?.subtle?.digest) {
    return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }
  return sha256HexShared(bytes);
}

async function hmac(crypto, keyBytes, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

/**
 * 生成 SigV4 签名材料。
 * `headers` 需已含 `x-amz-date` 与 `x-amz-content-sha256`；`host` 由本函数补。
 */
export async function signRequest({
  method,
  url,
  headers,
  payloadHash,
  region,
  accessKeyId,
  secretAccessKey,
  crypto = globalThis.crypto,
  now = new Date(),
}) {
  const u = new URL(url);
  // new URL 的 pathname 已是百分号编码形态（如 `/mybucket/Alice%20Pack.zip`），
  // SigV4 的 canonicalUri 必须直接用它；再过 encodePath 会二次编码成 `%2520`，
  // 与实发 URL（:154 只对原始 key 编码一次）不一致 ⇒ 403 SignatureDoesNotMatch。
  const canonicalUri = u.pathname || '/';
  const query = [...u.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeSegment(k)}=${encodeSegment(v)}`)
    .join('&');
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim();
  lower.host = u.host;
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const { amz, day } = amzDates(now);
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = [ALGORITHM, amz, scope, await sha256Hex(crypto, canonicalRequest)].join('\n');

  let signingKey = new TextEncoder().encode(`AWS4${secretAccessKey}`);
  for (const part of [day, region, 's3', 'aws4_request']) {
    signingKey = await hmac(crypto, signingKey, part);
  }
  const signature = toHex(await hmac(crypto, signingKey, stringToSign));
  const authorization = `${ALGORITHM} Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { canonicalRequest, stringToSign, signature, authorization, amz, signedHeaders };
}

/** 对象存储的基础地址（path-style 或 virtual-hosted）；无效端点返回 ''。 */
export function buildBaseUrl(config) {
  const endpoint = String(config.endpoint || '').replace(/\/+$/, '');
  const bucket = String(config.bucket || '');
  if (!endpoint || !bucket) return '';
  try {
    if (config.pathStyle) {
      new URL(endpoint);
      return `${endpoint}/${encodeSegment(bucket)}`;
    }
    const u = new URL(endpoint);
    const built = `${u.protocol}//${bucket}.${u.host}`;
    new URL(built); // 纯 IP 端点在虚拟主机风格下不是合法 URL，这里提前拒绝
    return built;
  } catch {
    return '';
  }
}

/** 解析 ListObjectsV2 的 XML（只取 key / size / 时间）。 */
export function parseListXml(xml) {
  const out = [];
  const blocks = String(xml || '').match(/<Contents>[\s\S]*?<\/Contents>/g) || [];
  const pick = (block, tag) => {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
    // 实体反转义：对象名里的 `&amp;`（如 "A &amp; B.zip"）必须还原，否则列出的 key 与真实对象不一致。
    return m ? decodeXmlEntities(m[1]) : '';
  };
  for (const block of blocks) {
    out.push({
      key: pick(block, 'Key'),
      size: Number(pick(block, 'Size')) || 0,
      lastModified: pick(block, 'LastModified'),
    });
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(String(xml || ''));
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(String(xml || ''));
  // 分页 token 会被原样回填进下一次请求的 query：必须反转义，
  // 否则含 `&amp;` 的 token 会被当成参数分隔符，第二页直接 400。
  return { items: out, truncated, nextToken: tokenMatch ? decodeXmlEntities(tokenMatch[1]) : '' };
}

/**
 * 创建客户端。所有方法返回 `{ ok, status, message }`（成功时带数据），不抛异常。
 *
 * 超时与中止（2026-12-06 补齐）：
 * - 每次请求独立 `AbortController` + 定时器 ⇒ 卡死的连接不会让整次传输永远 pending；
 * - 调用方传入外部 `signal` 时与超时控制器**串联**：外部中止立即传给 fetch，
 *   且返回 `code:'aborted'` 而不是伪装成网络错误（上层据此区分「用户取消」与「真的坏了」）；
 * - 控制面（HEAD / DELETE / LIST）用 `timeoutMs`，数据面（GET / PUT）用 `transferTimeoutMs`，
 *   与 WebDAV 同源，避免慢上行被 20 秒判死。
 * @param {{config: object, fetchImpl?: Function, crypto?: Crypto, timeoutMs?: number, transferTimeoutMs?: number}} options
 */
export function createS3Client({
  config,
  fetchImpl = globalThis.fetch,
  crypto = globalThis.crypto,
  timeoutMs = 20_000,
  transferTimeoutMs = 120_000,
} = {}) {
  const base = buildBaseUrl(config);
  const region = config.region || 'us-east-1';
  const ready = !!(base && config.accessKeyId && config.secretAccessKey && fetchImpl && crypto?.subtle);

  async function request(method, key, {
    body, query = '', contentType, as = 'bytes', extraHeaders = {}, signal: outerSignal = null, timeout,
  } = {}) {
    if (!ready) return { ok: false, status: 0, message: 'not-configured' };
    if (outerSignal?.aborted) return { ok: false, status: 0, code: 'aborted', message: 'aborted' };
    const url = `${base}/${key ? encodePath(key) : ''}${query}`;
    // 数据面放宽超时（分片 8 MiB 在慢上行上需要更久），其余用控制面超时。
    const limit = Number.isFinite(timeout) && timeout > 0
      ? timeout
      : (method === 'GET' || method === 'PUT' ? transferTimeoutMs : timeoutMs);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    /**
     * ⚠️ 超时必须覆盖**整个请求过程**，不能只包住 `fetchImpl`（2026-12-08 实测缺陷）：
     * 签名是异步的（多次 `crypto.subtle.digest/sign`），当 `timeoutMs` 很短
     * （单测用 5ms）或宿主 WebCrypto 极慢时，定时器在**签名阶段**就到点了 ——
     * 此时还没有 fetch 可 abort，Promise 便永不 settle（`headObject` 永远 pending，
     * UI 上表现为「网络卡死」）。故这里用 `withTimeout` 对「签名 + 请求」整体竞速，
     * 定时器同时 abort controller（尽快释放连接）。
     */
    const timer = controller ? setTimeout(() => controller.abort(), limit) : null;
    // 外部 signal 串联：中止即转发，且不依赖定时器。
    const onOuterAbort = () => { try { controller?.abort(); } catch { /* 已中止 */ } };
    if (outerSignal && controller) outerSignal.addEventListener?.('abort', onOuterAbort);
    try {
      return await withTimeout(async () => {
        const payload = body || new Uint8Array(0);
        const payloadHash = await sha256Hex(crypto, payload);
        const { amz } = amzDates();
        const headers = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz, ...extraHeaders };
        if (contentType) headers['content-type'] = contentType;
        const { authorization } = await signRequest({
          method,
          url,
          headers,
          payloadHash,
          region,
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          crypto,
        });
        // 签名是异步的（多次 subtle.digest/sign）：期间外部 signal 可能已中止，
        // 此时再发请求就是「用户点了取消，网络还在跑」。发请求前再核一次。
        if (outerSignal?.aborted) return { ok: false, status: 0, code: 'aborted', message: 'aborted' };
        const res = await fetchImpl(url, {
          method,
          headers: { ...headers, Authorization: authorization },
          body: method === 'PUT' || method === 'POST' ? payload : undefined,
          signal: controller?.signal,
        });
        if (!res.ok) {
          let detail = '';
          try {
            detail = (await res.text()).slice(0, 200);
          } catch {
            detail = '';
          }
          return { ok: false, status: res.status, message: detail || `http-${res.status}`, headers: res.headers };
        }
        if (method === 'HEAD' || method === 'DELETE') {
          return { ok: true, status: res.status, headers: res.headers };
        }
        if (method !== 'GET' && method !== 'POST') return { ok: true, status: res.status, headers: res.headers };
        if (method === 'POST') {
          return { ok: true, status: res.status, text: await res.text(), headers: res.headers };
        }
        if (as === 'text') return { ok: true, status: res.status, text: await res.text(), headers: res.headers };
        return { ok: true, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), headers: res.headers };
      }, limit, { message: `timeout-${limit}ms` });
    } catch (error) {
      // 外部中止优先判定：AbortError 可能来自超时也可能是用户取消，两者语义不同。
      if (outerSignal?.aborted) return { ok: false, status: 0, code: 'aborted', message: 'aborted' };
      // 超时来源有三条（定时器 abort / withTimeout 竞速 / 底层直接抛 AbortError），
      // 统一按「超时」归类；`TimeoutError` 是本仓 async-utils 的稳定形态。
      const isTimeout = error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'TIMEOUT';
      return {
        ok: false,
        status: 0,
        code: isTimeout ? 'timeout' : 'network',
        message: isTimeout ? `timeout-${limit}ms` : String(error?.message || error),
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (outerSignal && controller) outerSignal.removeEventListener?.('abort', onOuterAbort);
    }
  }

  /**
   * 分片上传（multipart），仅在单对象超过阈值时由 `putObject` 调用。
   *
   * 顺序固定：create → uploadPart(1..n) → complete；任一步失败都 `abort`
   * 清掉未完成的分片（否则远端会留下看不见的垃圾并按存储计费）。
   * 每个 part 必须 ≥ 5 MiB（最后一片除外），这由 `partSize` 默认 64 MiB 保证。
   *
   * @returns {{ok:true, status:number, uploadId:string, parts:Array, etag:string, multipart:true}
   *   | {ok:false, status?:number, message?:string, code?:string}}
   */
  async function multipartPut(key, bytes, { contentType, signal, partSize }) {
    const total = Number(bytes?.length ?? bytes?.byteLength ?? 0) || 0;
    const size = Math.max(5 * 1024 * 1024, Number(partSize) || 64 * 1024 * 1024);
    const created = await request('POST', key, { query: '?uploads', contentType, as: 'text', signal });
    if (!created.ok) return created;
    const uploadId = pickXmlTag(created.text, 'UploadId');
    if (!uploadId) return { ok: false, status: created.status, message: 'missing-upload-id' };

    const parts = [];
    try {
      let partNumber = 1;
      for (let start = 0; start < total; start += size, partNumber += 1) {
        const slice = bytes.subarray(start, Math.min(total, start + size));
        const uploaded = await request('PUT', key, {
          body: slice,
          signal,
          query: `?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`,
          as: 'text',
        });
        if (!uploaded.ok) throw Object.assign(new Error('upload-part-failed'), { result: uploaded });
        parts.push({
          partNumber,
          etag: String(uploaded.headers?.get?.('etag') || '').replace(/^"|"$/g, ''),
          size: slice.length,
        });
      }
      const completed = await completeMultipartInternal(key, uploadId, parts, { signal });
      if (!completed.ok) return completed;
      return {
        ok: true,
        status: completed.status,
        multipart: true,
        uploadId,
        parts,
        // Complete 的 ETag 在 XML 响应体里（不是响应头），必须从 body 取。
        etag: pickXmlTag(completed.text, 'ETag').replace(/^"|"$/g, ''),
      };
    } catch (error) {
      // 失败收口：尽力清掉未完成的分片上传，原始失败原因优先返回。
      try {
        // 取消上传时外部 signal 已 aborted，清理 DELETE 不复用该 signal（靠 request 自身超时有界收尾），避免远端孤儿分片泄漏。
        await request('DELETE', key, { query: `?uploadId=${encodeURIComponent(uploadId)}`, signal: null });
      } catch { /* 清理失败不覆盖原始错误 */ }
      return error?.result || { ok: false, status: 0, message: String(error?.message || error) };
    }
  }

  /** 与对外 `completeMultipart` 共用同一份 XML 拼装（单一真源，避免两处转义不一致）。 */
  function completeMultipartInternal(key, uploadId, parts, { signal = null } = {}) {
    const esc = (value) => String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const body = '<CompleteMultipartUpload>'
      + parts.map((part) => `<Part><PartNumber>${Math.max(1, Math.trunc(part.partNumber))}</PartNumber>`
        + `<ETag>"${esc(part.etag)}"</ETag></Part>`).join('')
      + '</CompleteMultipartUpload>';
    return request('POST', key, {
      body: new TextEncoder().encode(body),
      signal,
      query: `?uploadId=${encodeURIComponent(uploadId)}`,
      contentType: 'application/xml',
      as: 'text',
    });
  }

  return {
    ready,
    /**
     * 上传对象。小对象走单 PUT（行为与旧实现逐字节相同），大对象自动切分片上传。
     *
     * 审计 §A.2 第 98-102 行原状：`createMultipart/uploadPart/completeMultipart/abortMultipart`
     * 全仓零调用 = 死代码；而 AWS 单 PUT 上限 5 GB，超过就必然被拒。
     * 选择保留并按需接线（而非删除），理由是断点续传已按对象名幂等，multipart 只在
     * **单个对象**> 阈值时才需要，且必须有人真的能触发它，否则死代码会再次腐化。
     *
     * 阈值与分片大小可注入（默认 4 GiB / 64 MiB），便于单测用小阈值覆盖真实调用顺序；
     * 默认路径不受影响：小于阈值 ⇒ 一次 `request('PUT')`，不产生任何额外请求。
     */
    async putObject(key, bytes, {
      contentType = 'application/octet-stream',
      signal = null,
      multipartThresholdBytes = 4 * 1024 * 1024 * 1024,
      multipartPartSize = 64 * 1024 * 1024,
    } = {}) {
      const size = Number(bytes?.length ?? bytes?.byteLength ?? 0) || 0;
      if (size <= multipartThresholdBytes) {
        return request('PUT', key, { body: bytes, contentType, signal });
      }
      return multipartPut(key, bytes, { contentType, signal, partSize: multipartPartSize });
    },
    async getObject(key, { signal = null } = {}) {
      return request('GET', key, { as: 'bytes', signal });
    },
    /** Range GET：`start`/`end` 均为闭区间字节偏移。 */
    async getObjectRange(key, { start = 0, end = 0, signal = null } = {}) {
      return request('GET', key, {
        as: 'bytes',
        signal,
        extraHeaders: { Range: `bytes=${Math.max(0, start)}-${Math.max(0, end)}` },
      });
    },
    async headObject(key, { signal = null } = {}) {
      const result = await request('HEAD', key, { signal });
      if (!result.ok) return result;
      return {
        ok: true,
        status: result.status,
        size: Number(result.headers?.get?.('content-length')) || 0,
        etag: String(result.headers?.get?.('etag') || '').replace(/^"|"$/g, ''),
        lastModified: String(result.headers?.get?.('last-modified') || ''),
      };
    },
    async deleteObject(key, { signal = null } = {}) {
      return request('DELETE', key, { signal });
    },
    /** 开始分片上传，返回 `uploadId`。 */
    async createMultipart(key, { contentType = 'application/octet-stream', signal = null } = {}) {
      const result = await request('POST', key, { query: '?uploads', contentType, as: 'text', signal });
      if (!result.ok) return result;
      const uploadId = pickXmlTag(result.text, 'UploadId');
      if (!uploadId) return { ok: false, status: result.status, message: 'missing-upload-id' };
      return { ok: true, status: result.status, uploadId };
    },
    async uploadPart(key, uploadId, partNumber, bytes, { signal = null } = {}) {
      const result = await request('PUT', key, {
        body: bytes,
        signal,
        query: `?partNumber=${Math.max(1, Math.trunc(partNumber))}&uploadId=${encodeURIComponent(uploadId)}`,
        as: 'text',
      });
      if (!result.ok) return result;
      return {
        ok: true,
        status: result.status,
        etag: String(result.headers?.get?.('etag') || '').replace(/^"|"$/g, ''),
      };
    },
    async completeMultipart(key, uploadId, parts = [], { signal = null } = {}) {
      // ETag 必须做 XML 转义：别名前缀的 ETag 可能含 `&`，直接拼进 `<ETag>` 会让
      // CompleteMultipartUpload 响应体变成非法 XML（400）。转义实现只在
      // `completeMultipartInternal` 一处（单一真源）。
      const result = await completeMultipartInternal(key, uploadId, parts, { signal });
      if (!result.ok) return result;
      return { ...result, etag: pickXmlTag(result.text, 'ETag') || '' };
    },
    async abortMultipart(key, uploadId, { signal = null } = {}) {
      const result = await request('DELETE', key, {
        signal,
        query: `?uploadId=${encodeURIComponent(uploadId)}`,
      });
      if (!result.ok && result.status === 404) return { ok: true, status: 404, alreadyMissing: true };
      return result;
    },
    /**
     * 列对象（ListObjectsV2 分页）。
     *
     * 审计 §A.2 第 112 行：旧实现 `maxPages = 5` 且**静默截断**——前缀下超过 5×1000
     * 个对象时列表不全，`pruneFullSnapshots` 会漏删旧快照却以为删干净了。
     * 现在：
     * - `maxPages` 默认 1000 页（约 100 万对象），仍可参数化；
     * - 真被上限截断时回传 `truncated: true`，并给出 `pages` / `nextToken`，
     *   调用方（保留策略 / UI）必须据此降级，不得假装拿到了全集；
     * - 未被截断时 `truncated: false`（不再让调用方猜）。
     */
    async listObjects(prefix = '', { maxPages = DEFAULT_MAX_PAGES, signal = null } = {}) {
      if (!ready) return { ok: false, status: 0, message: 'not-configured' };
      const items = [];
      let token = '';
      let pages = 0;
      for (let page = 0; page < maxPages; page += 1) {
        const params = new URLSearchParams({ 'list-type': '2' });
        if (prefix) params.set('prefix', prefix);
        if (token) params.set('continuation-token', token);
        const result = await request('GET', '', { query: `?${params.toString()}`, as: 'text', signal });
        if (!result.ok) return result;
        const parsed = parseListXml(result.text);
        items.push(...parsed.items);
        pages += 1;
        if (!parsed.truncated || !parsed.nextToken) {
          return { ok: true, status: 200, items, pages, truncated: false };
        }
        token = parsed.nextToken;
      }
      // 走完上限仍有下一页 ⇒ 如实标记截断（附 nextToken 便于后续续列）。
      return { ok: true, status: 200, items, pages, truncated: true, nextToken: token };
    },
  };
}

/**
 * 从 S3 XML 响应取标签值（UploadId 等）。
 *
 * 必须做实体反转义：对象名里的 `&` 在 XML 里是 `&amp;`，直接把原始片段回填进
 * 后续请求（CompleteMultipartUpload 的 UploadId 通常安全，但 Key 会带用户数据）
 * 会拿到未解码文本，或把 `&lt;` 当作标签边界。
 */
function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (whole, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (whole, code) => {
      const n = parseInt(code, 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    })
    // `&amp;` 必须最后解：先解会把 `&amp;lt;` 变成 `<`（双重解码错误）。
    .replace(/&amp;/g, '&');
}

/** 从 S3 XML 响应取标签值（UploadId 等）。 */
function pickXmlTag(xml, tag) {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(String(xml || ''));
  return match ? decodeXmlEntities(match[1].trim()) : '';
}
