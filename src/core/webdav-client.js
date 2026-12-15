/**
 * WebDAV 客户端（纯逻辑 + 注入 fetch）
 *
 * 设计前提（用户裁定 2026-11-09）：**任何单一方法被禁都不能让整体失败**。
 * 主路径只依赖 GET / PUT / HEAD / DELETE；PROPFIND / MKCOL / OPTIONS 全部可降级。
 * 不使用 PATCH / LOCK / MOVE 作为主路径。
 *
 * 分层约束：`src/core/`，禁止 DOM；浏览器与 Node 共用。
 *
 * 2026-11-12 真机实测（Apache 2.4 mod_dav 前置 Caddy）：
 *   `OPTIONS` 的 `Allow` **不含 PUT / MKCOL**，但 `PUT` 201、`MKCOL` 201 都正常。
 *   ⇒ `Allow` 只能当**参考**，不能据此判定「不可写」；能力以真实请求结果为准。
 */

import { applyProxy } from './net-proxy.js';
import { sanitizeRelativePath } from './path-safety.js';

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>'
  + '<d:propfind xmlns:d="DAV:"><d:prop>'
  + '<d:displayname/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/>'
  + '</d:prop></d:propfind>';

const DEFAULT_TIMEOUT_MS = 20_000;
/**
 * 数据面（PUT / GET）超时单独放宽。
 *
 * 依据：分片默认 8 MiB，20 秒内传完要求 ≈410 KB/s。远端酒馆、家宽上行经常达不到，
 * 于是**每一片都超时**、上传永远失败（20 秒对控制类请求够，对数据面不够）。
 * 120 秒对应 ≈70 KB/s 下限；更慢的链路仍会如实超时，不伪造成功。
 */
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;

/** 路径段编码，保留 `/`；先做段级净化（防 `..` 穿越）。 */
export function encodeDavPath(path) {
  return sanitizeRelativePath(path).split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/**
 * 归一 ETag：剥离 `W/`（弱校验）前缀与包裹的双引号。
 *
 * 为什么必须剥离（HANDOFF §2.3 第 4 项，RFC 9110 §8.8.3）：
 * 弱 ETag 的形态是 `W/"abc123"`。`If-Match` 做的是**强比对**，规范明确要求
 * 「强比较不得使用弱 ETag」——把 `W/"abc123"` 原样回填进 `If-Match`，服务端要么判 412
 * （乐观锁永远失败、写入被永久阻塞），要么按实现差异静默忽略（乐观锁形同不存在）。
 * 本仓的乐观锁只需要「内容是否变化」这一语义，故统一取**不透明校验值本体**：
 * 去 `W/`、去最外层引号；两侧（HEAD 读到 / PUT 回填）走同一个函数，保证可比。
 *
 * @param {unknown} value 原始 ETag 头（可能含 `W/`、引号、空白）
 * @returns {string} 归一后的不透明校验值；缺失返回空串（调用方据此不做条件写）
 */
export function normalizeETag(value) {
  let text = value === null || value === undefined ? '' : String(value).trim();
  if (!text) return '';
  // 弱校验前缀：大小写不敏感，允许 `W/ "abc"` 这类带空格的脏形态（有人手写过）。
  text = text.replace(/^W\s*\/\s*/i, '').trim();
  // 只剥最外层引号：内部引号属校验值本体，不能动。
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1);
  }
  return text.trim();
}

/** 拼接 WebDAV 对象地址；base 末尾斜杠归一。 */
export function joinDavUrl(baseUrl, name = '') {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const tail = String(name || '').replace(/^\/+/, '');
  if (!base) return '';
  return tail ? `${base}/${encodeDavPath(tail)}` : base;
}

/** `Allow: OPTIONS, GET, PUT` → Set('OPTIONS','GET','PUT')。 */
export function parseOptionsAllow(header) {
  return new Set(
    String(header || '')
      .split(',')
      .map((part) => part.trim().toUpperCase())
      .filter(Boolean),
  );
}

/**
 * XML 实体反转义。
 *
 * 为什么必须在 `pickTag` 里做：PROPFIND 返回的 `<d:href>` 是**已 XML 转义**的，
 * 文件名里的 `&` 是 `&amp;`、`'` 是 `&apos;`。此前只做 `decodeURIComponent`，
 * 于是含 `&` 的条目名被当成 `A%20&amp;%20B.zip` 这样的字符串：
 * 列表展示错、按名回取（restore）404 —— 而且只在少数文件名上翻车，极难复现。
 */
export function decodeXmlEntities(text) {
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
    // `&amp;` 必须**最后**解：先解会把 `&amp;lt;` 变成 `<`（双重解码，注入语义）。
    .replace(/&amp;/g, '&');
}

function pickTag(block, tag) {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`,
    'i',
  );
  const match = re.exec(String(block || ''));
  return match ? decodeXmlEntities(match[1].trim()) : '';
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 取 URL 的路径（解码、去尾斜杠），用于比较「是不是同一个条目」。 */
function pathOfUrl(url, base) {
  const raw = String(url || '');
  if (!raw) return '';
  try {
    const resolved = base ? new URL(raw, base.endsWith('/') ? base : `${base}/`) : new URL(raw);
    return safeDecode(resolved.pathname).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * href → 可读名字。
 *
 * 顺序纪律（2026-12-06 修复）：XML 实体与百分号编码**可能叠加**，两种服务器都真实存在：
 * - `A%20%26%20B.zip`（Apache：先编码后转义，`&` 变成 `%26`）
 * - `A%20%26amp%3B%20B.zip`（先转义后编码，`&amp;` 整体被编码）
 * 因此不能只做一次固定顺序的解码。正确做法是**归一化式反复解码**：
 * 每轮先解百分号、再解实体；若结果仍在变化就再来一轮，直到稳定。
 * 只用一次 `decodeURIComponent + decodeXmlEntities` 会把第二种形态留下字面 `&amp;`。
 */
function hrefToName(href) {
  const raw = href.split('/').filter(Boolean).pop() || '';
  let current = raw;
  for (let round = 0; round < 3; round += 1) {
    const next = decodeXmlEntities(safeDecode(current));
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * 解析 PROPFIND 207 响应。
 * 不依赖 DOMParser（核心层禁止 DOM），用容错正则处理带/不带命名空间两种形状。
 * @param {string} xml
 * @returns {Array<{href:string,name:string,size:number,lastModified:string,isDir:boolean}>}
 */
export function parsePropfindXml(xml) {
  const blocks = String(xml || '').match(
    /<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/gi,
  ) || [];
  return blocks.map((block) => {
    const href = pickTag(block, 'href');
    if (!href) return null;
    return {
      href,
      name: hrefToName(href),
      size: Number(pickTag(block, 'getcontentlength')) || 0,
      lastModified: pickTag(block, 'getlastmodified'),
      isDir: /<(?:[\w-]+:)?collection\b/i.test(block),
    };
  }).filter(Boolean);
}

/** 从 `<d:upload-id>` 之类的 XML 取一个标签值。 */
export function pickXmlTag(xml, tag) {
  return pickTag(xml, tag);
}

function base64(text) {
  if (typeof globalThis.btoa === 'function') {
    return globalThis.btoa(unescape(encodeURIComponent(text)));
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  return '';
}

/** 错误分类：调用方据此提示，不做无意义重试。 */
export function classifyDavError(status, error) {
  const message = String(error?.message || error || '').toLowerCase();
  if (error?.name === 'AbortError') return 'timeout';
  if (status === 0) {
    return /failed to fetch|networkerror|load failed/.test(message) ? 'cors-blocked' : 'network';
  }
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 405 || status === 501) return 'method-not-allowed';
  if (status === 409) return 'conflict';
  if (status === 423) return 'locked';
  if (status >= 500) return 'server';
  return 'http';
}

/**
 * 创建 WebDAV 客户端。
 * @param {{
 *   config: {baseUrl:string, username?:string, password?:string},
 *   fetchImpl?: Function,
 *   timeoutMs?: number,
 *   transferTimeoutMs?: number,
 *   proxyUrl?: string,
 * }} options
 */
export function createWebdavClient({
  config = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  transferTimeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS,
  proxyUrl = '',
} = {}) {
  const baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');
  const ready = Boolean(baseUrl && fetchImpl);
  const auth = config.username
    ? `Basic ${base64(`${config.username}:${config.password || ''}`)}`
    : '';

  async function request(method, name, { body, headers = {}, range, timeout, signal: outerSignal = null, read = null } = {}) {
    if (!ready) return { ok: false, status: 0, code: 'not-configured', message: 'not-configured' };
    if (outerSignal?.aborted) return { ok: false, status: 0, code: 'aborted', message: 'aborted' };
    const url = applyProxy(joinDavUrl(baseUrl, name), proxyUrl);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const limit = Number.isFinite(timeout) && timeout > 0 ? timeout : timeoutMs;
    const timer = controller ? setTimeout(() => controller.abort(), limit) : null;
    // 外部 signal 串联：用户取消必须立刻打断在途请求，且与「超时」区分开
    //（超时是环境问题可重试，取消是用户意图不可重试）。
    const onOuterAbort = () => { try { controller?.abort(); } catch { /* 已中止 */ } };
    if (outerSignal && controller) outerSignal.addEventListener?.('abort', onOuterAbort);
    const sendHeaders = { ...headers };
    if (auth) sendHeaders.Authorization = auth;
    if (range) sendHeaders.Range = range;
    try {
      const response = await fetchImpl(url, {
        method,
        headers: sendHeaders,
        body,
        signal: controller?.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          code: classifyDavError(response.status),
          message: `http-${response.status}`,
          headers: response.headers,
        };
      }
      const out = { ok: true, status: response.status, headers: response.headers, response };
      // 体读取必须留在 timeout 与 outerSignal 作用域内：连接在响应头之后卡死或被取消时才能及时中止并归一错误。
      if (read === 'bytes') out.bytes = new Uint8Array(await response.arrayBuffer());
      else if (read === 'text') out.text = await response.text();
      return out;
    } catch (error) {
      if (outerSignal?.aborted) {
        return { ok: false, status: 0, code: 'aborted', message: 'aborted' };
      }
      const isTimeout = error?.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        code: isTimeout ? 'timeout' : classifyDavError(0, error),
        message: isTimeout ? `timeout-${limit}ms` : String(error?.message || error),
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (outerSignal && controller) outerSignal.removeEventListener?.('abort', onOuterAbort);
    }
  }

  return {
    ready,
    baseUrl,

    /** OPTIONS 探测能力；405/501 也不算整体失败（degraded）。
     *  `Allow` 只是参考：实测 Apache 的 Allow 不含 PUT/MKCOL 却支持写入，
     *  因此能力一律按「可尝试」返回，真实结果由 PUT / MKCOL / PROPFIND 说话；
     *  声明值另放 `declared` 供展示，**不得**用它禁用上传按钮。 */
    async probe() {
      const result = await request('OPTIONS', '');
      if (!result.ok && result.code !== 'method-not-allowed') return result;
      const allow = result.ok ? parseOptionsAllow(result.headers?.get?.('allow')) : new Set();
      const known = allow.size > 0;
      return {
        ok: true,
        status: result.status,
        allow,
        degraded: !result.ok || !known,
        canRead: true,
        /* 写入能力不按 Allow 判死：留 true，由真实 PUT / MKCOL 结果说话。 */
        canWrite: true,
        canList: true,
        canMakeCollection: true,
        declared: {
          read: !known || allow.has('GET') || allow.has('HEAD'),
          write: !known || allow.has('PUT'),
          list: !known || allow.has('PROPFIND'),
          makeCollection: !known || allow.has('MKCOL'),
          delete: !known || allow.has('DELETE'),
        },
      };
    },

    async headObject(name, { signal = null } = {}) {
      const result = await request('HEAD', name, { signal });
      if (!result.ok) return result;
      return {
        ok: true,
        status: result.status,
        size: Number(result.headers?.get?.('content-length')) || 0,
        etag: normalizeETag(result.headers?.get?.('etag')),
        lastModified: String(result.headers?.get?.('last-modified') || ''),
      };
    },

    async getObject(name, { range, signal = null } = {}) {
      const result = await request('GET', name, { range, timeout: transferTimeoutMs, signal, read: 'bytes' });
      if (!result.ok) return result;
      return {
        ok: true,
        status: result.status,
        bytes: result.bytes,
      };
    },

    /**
     * 写对象。
     *
     * 条件写（审计 §A.2 第 107 行）：`ifMatch` / `ifNoneMatch` 落到 `If-Match` /
     * `If-None-Match` 头，用于 `index.json` 这类「读-改-写」的乐观锁。
     * 失败语义必须区分：412/409 是**并发冲突**（`precondition-failed`，不可当网络错误
     * 重试，重试只会覆盖别人的写入），其它仍走常规错误分类。
     *
     * @param {string} name
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {{contentType?:string, signal?:AbortSignal|null, ifMatch?:string, ifNoneMatch?:string}} [options]
     */
    async putObject(name, bytes, {
      contentType = 'application/octet-stream',
      signal = null,
      ifMatch = '',
      ifNoneMatch = '',
    } = {}) {
      const conditional = {};
      // 两侧同源归一：调用方可能把 HEAD 读到的原始头（含 W/ 与引号）直接回填，
      // 这里再归一一次，保证 If-Match 里出现的永远是强比对可用的不透明值。
      if (ifMatch) conditional['If-Match'] = normalizeETag(ifMatch);
      if (ifNoneMatch) conditional['If-None-Match'] = String(ifNoneMatch);
      const result = await request('PUT', name, {
        body: bytes,
        signal,
        headers: { 'Content-Type': contentType, ...conditional },
        timeout: transferTimeoutMs,
      });
      if (!result.ok && (result.status === 412 || result.status === 409)) {
        // 412 Precondition Failed / 409 Conflict：条件写没通过 ⇒ 明确告诉调用方去重读合并。
        return {
          ok: false,
          status: result.status,
          code: 'precondition-failed',
          message: `precondition-failed-${result.status}`,
          headers: result.headers,
        };
      }
      return result;
    },

    async deleteObject(name, { signal = null } = {}) {
      const result = await request('DELETE', name, { signal });
      // 404 视为已经不存在；删除语义上等价成功。
      if (!result.ok && result.status === 404) return { ok: true, status: 404, alreadyMissing: true };
      return result;
    },

    /** MKCOL；405（已存在）/409（父级缺失）由调用方决定是否补父级。 */
    async makeCollection(name) {
      const result = await request('MKCOL', name);
      if (!result.ok && (result.status === 405 || result.status === 409)) {
        return { ok: true, status: result.status, alreadyExists: result.status === 405, parentMissing: result.status === 409 };
      }
      return result;
    },

    /**
     * 逐级创建集合；单级 405/409 不阻断，由最终 PUT 给出真实结果。
     * @param {string} path
     */
    async ensureCollection(path) {
      const segments = String(path || '').split('/').filter(Boolean);
      let current = '';
      const results = [];
      for (const segment of segments) {
        current = current ? `${current}/${segment}` : segment;
        const result = await request('MKCOL', current);
        const normalized = (!result.ok && (result.status === 405 || result.status === 409))
          ? { ok: true, status: result.status, alreadyExists: result.status === 405, parentMissing: result.status === 409 }
          : result;
        results.push({ path: current, ...normalized });
        if (!normalized.ok) return { ok: false, results };
      }
      return { ok: true, results };
    },

    /** PROPFIND Depth:1；405/501 明确返回 `list-not-supported`。 */
    async list(name = '', { signal = null } = {}) {
      const result = await request('PROPFIND', name, {
        signal,
        read: 'text',
        headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      if (!result.ok) {
        if (result.status === 405 || result.status === 501) {
          return { ok: false, status: result.status, code: 'list-not-supported' };
        }
        return result;
      }
      const xml = result.text;
      const items = parsePropfindXml(xml);
      /* 过滤「自身条目」：PROPFIND Depth:1 会把请求的集合本身也返回，
         直接喂给列表会多出一个与前缀同名的目录（部分服务器不报 resourcetype）。 */
      const selfUrl = joinDavUrl(baseUrl, name);
      const selfPath = pathOfUrl(selfUrl);
      return {
        ok: true,
        status: result.status,
        items: selfPath
          ? items.filter((item) => pathOfUrl(item.href, selfUrl) !== selfPath)
          : items,
      };
    },

    /**
     * 真实自检：OPTIONS → PROPFIND → MKCOL → PUT → GET 校验 → DELETE。
     *
     * 分级：`OPTIONS` / `PROPFIND` 是**参考项**（服务器可禁用 PROPFIND，上传下载仍可用，
     * 与「任一方法被禁不能让整体失败」的设计前提一致）；`MKCOL/PUT/GET/DELETE` 是必需项。
     * 只写一个临时小文件并删掉；必需项失败即停，如实返回该步，不伪造成功。
     * @param {{prefix?: string, dir?: string}} [options] 目录前缀（写入位置）与测试目录
     */
    async selfTest({ prefix = '', dir = '' } = {}) {
      const steps = [];
      if (!ready) return { ok: false, code: 'not-configured', steps, failedStep: 'config' };
      const cleanPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
      const testDir = String(dir || '').replace(/^\/+|\/+$/g, '')
        || (cleanPrefix ? `${cleanPrefix}/.stpt-selftest` : '.stpt-selftest');
      const push = (step, result, detail = '', advisory = false) => {
        const row = {
          step,
          ok: !!result?.ok,
          advisory,
          status: Number(result?.status) || 0,
          code: result?.code || '',
          detail,
        };
        steps.push(row);
        return row;
      };
      const stop = (row, code = '') => ({
        ok: false,
        steps,
        failedStep: row.step,
        code: code || row.code,
        advisoryFailed: steps.filter((s) => s.advisory && !s.ok).length,
      });

      push('OPTIONS', await this.probe(), 'Capability', true);
      const listed = await this.list(cleanPrefix);
      push('PROPFIND', listed, listed.ok ? `${listed.items.length} 项` : (listed.code || '目录不可列'), true);

      const made = await this.ensureCollection(testDir);
      const rowMk = push('MKCOL', made, testDir);
      if (!made.ok) return stop(rowMk);

      const name = `${testDir}/.probe-${Date.now().toString(36)}.txt`;
      const content = `webdav-probe-${Math.random().toString(36).slice(2)}`;
      const bytes = new TextEncoder().encode(content);
      const put = await this.putObject(name, bytes, { contentType: 'text/plain; charset=utf-8' });
      const rowPut = push('PUT', put, `${bytes.length} B`);
      if (!put.ok) return stop(rowPut);

      const got = await this.getObject(name);
      const gotText = got.ok ? new TextDecoder().decode(got.bytes) : '';
      const same = got.ok && gotText === content;
      const rowGet = push('GET', { ok: same, status: got.status, code: got.code }, same ? '内容一致' : `内容不一致（${got.bytes?.length || 0} B）`);
      if (!rowGet.ok) {
        await this.deleteObject(name);
        return stop(rowGet, got.code || 'content-mismatch');
      }

      const removed = await this.deleteObject(name);
      const rowDel = push('DELETE', removed, name);
      if (!removed.ok) return stop(rowDel);

      /* 临时目录尽力清理。**必须带尾斜杠**：实测不带斜杠会被服务器 301 到
         `http://…/<dir>/`，跨协议重定向让浏览器预检直接失败并刷红控制台。 */
      await request('DELETE', `${testDir}/`);
      return { ok: true, steps, advisoryFailed: steps.filter((s) => s.advisory && !s.ok).length };
    },
  };
}
