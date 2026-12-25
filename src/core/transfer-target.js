import { resolveDefaultFetch } from './cors-bridge.js';
/**
 * 传输目标适配器（S3 / WebDAV 统一接口）
 *
 * 执行器只认 `head / put / get / list / remove / ensureCollection`，
 * 不关心底层协议；S3 与 WebDAV 的差异收敛在这里。
 *
 * ## 代理能力的事实（审计 §A.2 第 111 行 / §E 第 3 条）
 * `proxyUrl` **只对 WebDAV 生效**，S3 一律直连。这不是遗漏，是协议约束：
 * SigV4 会把 `Host` 签进 `SignedHeaders`，走改写 Host 的 HTTP 代理会导致
 * `SignatureDoesNotMatch`（403）。因此 S3 分支显式**不传** `proxyUrl`，并把
 * `proxySupported: false` / `proxyNote` 暴露在返回对象上，让设置页与诊断能
 * 程序化读取「这个目标到底支不支持代理」，而不是靠文档口口相传。
 */

import { createS3Client } from './s3-client.js';
import { createWebdavClient } from './webdav-client.js';

/**
 * @param {{
 *   kind?:'s3'|'webdav', config?:object, fetchImpl?:Function, proxyUrl?:string,
 *   timeoutMs?:number, transferTimeoutMs?:number, signal?:AbortSignal|null,
 * }} options
 *
 * `signal` 与超时在**目标层**统一收口：上层（transfer-runner / backup-set-runner）只认
 * `target.get/put/head`，不必各自记住给每个协议方法传 signal —— 漏传一处就等于
 * 「用户点了取消，但那个请求还在跑」。未传 signal 的调用保持原行为（向后兼容）。
 */
export function createTransferTarget({
  kind = 's3',
  config = {},
  fetchImpl = resolveDefaultFetch(),
  proxyUrl = '',
  timeoutMs = undefined,
  transferTimeoutMs = undefined,
  signal = null,
} = {}) {
  // 无 signal 时**不追加任何参数**：既有调用与单测断言的是「原样透传」，
  // 多传一个 `{}` 会改变调用形状（也会让第三方 fetchImpl 的严格断言失败）。
  const optionWithSignal = (extra) => {
    if (!signal) return extra;
    // 单次调用已传入 per-run signal（例如 transfer-runner 的 fail-fast runController.signal）时不得被目标级 signal 覆盖。
    if (extra && typeof extra === 'object' && extra.signal) return extra;
    return { ...extra, signal };
  };
  const timeoutOptions = {
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    ...(Number.isFinite(transferTimeoutMs) ? { transferTimeoutMs } : {}),
  };

  if (kind === 'webdav') {
    const dav = createWebdavClient({ config, fetchImpl, proxyUrl, ...timeoutOptions });
    return {
      kind,
      ready: dav.ready,
      // WebDAV 的代理是真实生效的（`applyProxy` 改写 URL），如实暴露给 UI/诊断。
      proxyUrl: String(proxyUrl || ''),
      proxySupported: Boolean(proxyUrl),
      proxyNote: proxyUrl ? 'WebDAV 经网络代理转发' : '未配置网络代理',
      head: (key, opts) => {
        const merged = optionWithSignal(opts);
        return merged && Object.keys(merged).length ? dav.headObject(key, merged) : dav.headObject(key);
      },
      put: (key, bytes, opts = {}) => dav.putObject(key, bytes, optionWithSignal(opts)),
      get: (key, { start, end, ...rest } = {}) => dav.getObject(key, optionWithSignal({
        ...rest,
        range: Number.isFinite(start) && Number.isFinite(end) ? `bytes=${start}-${end}` : undefined,
      })),
      remove: (key, opts) => {
        const merged = optionWithSignal(opts);
        return merged && Object.keys(merged).length ? dav.deleteObject(key, merged) : dav.deleteObject(key);
      },
      ensureCollection: (path) => dav.ensureCollection(path),
      async list(prefix = '') {
        const result = signal ? await dav.list(prefix, { signal }) : await dav.list(prefix);
        if (!result.ok) return { ok: false, status: result.status, message: result.code || result.message };
        const base = String(prefix || '').replace(/\/+$/, '');
        return {
          ok: true,
          status: result.status,
          items: (result.items || [])
            .filter((item) => item && !item.isDir && item.name)
            .map((item) => ({
              key: base ? `${base}/${item.name}` : item.name,
              size: item.size,
              lastModified: item.lastModified,
            })),
        };
      },
    };
  }

  // S3 分支：**显式不传 proxyUrl**（详见文件头注释：改 Host 会让 SigV4 失配）。
  const s3 = createS3Client({ config, fetchImpl, ...timeoutOptions });
  return {
    kind: 's3',
    ready: s3.ready,
    proxyUrl: '',
    proxySupported: false,
    proxyNote: 'S3 不走网络代理（签名 Host 会失配）',
    head: (key, opts) => {
      const merged = optionWithSignal(opts);
      return merged && Object.keys(merged).length ? s3.headObject(key, merged) : s3.headObject(key);
    },
    put: (key, bytes, opts = {}) => s3.putObject(key, bytes, optionWithSignal(opts)),
    get: (key, { start, end, ...rest } = {}) => {
      const ranged = Number.isFinite(start) && Number.isFinite(end);
      // 无额外选项且无 signal ⇒ 保持一参调用（调用形状不变）。
      const hasExtra = signal || Object.keys(rest).length > 0;
      if (ranged) return s3.getObjectRange(key, optionWithSignal({ ...rest, start, end }));
      return hasExtra ? s3.getObject(key, optionWithSignal(rest)) : s3.getObject(key);
    },
    remove: (key, opts) => {
      const merged = optionWithSignal(opts);
      return merged && Object.keys(merged).length ? s3.deleteObject(key, merged) : s3.deleteObject(key);
    },
    /**
     * 列对象：`truncated` / `pages` / `nextToken` 一律**原样透传**。
     *
     * 审计 §A.2 第 112 行要求在调用方（保留策略 / UI）能拿到「列表是否被截断」；
     * 适配层若在这里丢掉该标志，下层的如实标记又变回静默截断。
     */
    async list(prefix = '') {
      const result = signal ? await s3.listObjects(prefix, { signal }) : await s3.listObjects(prefix);
      if (!result.ok) return result;
      return {
        ok: true,
        status: result.status,
        items: result.items || [],
        truncated: Boolean(result.truncated),
        pages: Number(result.pages) || 0,
        ...(result.nextToken ? { nextToken: result.nextToken } : {}),
      };
    },
    ensureCollection: async () => ({ ok: true, results: [] }),
  };
}
