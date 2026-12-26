/**
 * Git 站点网络层（唯一 fetch 落点；核心层保持纯逻辑）。
 *
 * 有界等待：每个请求都带 AbortController + 超时，失败返回原因码而不是抛错；
 * 调用方一律按「未提供」降级，不伪造数据。
 */
import { decodeUtf8 } from '../core/codec-utils.js';
import {
  branchesEndpoint,
  commitsEndpoint,
  commitDetailEndpoint,
  tagsEndpoint,
  repoInfoEndpoint,
  remoteFileUrl,
  contentEndpoint,
  contentAcceptHeader,
  resolveSite,
  authHeaders,
  withTokenQuery,
  normalizeBranches,
  normalizeRepoInfo,
  normalizeLatestCommit,
  normalizeCommitList,
  normalizeTags,
  normalizeCommitFiles,
  userEndpoint,
  normalizeUser,
  githubApiBase,
} from '../core/git-site.js';
import { applyProxy } from '../core/net-proxy.js';
import { resolveDefaultFetch } from '../core/cors-bridge.js';

export const GIT_REMOTE_TIMEOUT_MS = 8000;

/* ===== 限流与条件请求的纯逻辑（可直接单测，无需 mock fetch） ===== */

/**
 * 读响应头：兼容 `Headers`（真 fetch / `Response`）、`Map`、普通对象与 `[k, v][]`。
 * 头名大小写不敏感；未提供时返回空串——不伪造 0（数据正确性铁律：读不到就写「未提供」）。
 * @param {Headers|Map|object|Array|null} headers
 * @param {string} name
 * @returns {string}
 */
export function readResponseHeader(headers, name) {
  const want = String(name || '').toLowerCase();
  if (!headers || !want) return '';
  const pick = (value) => (value === null || value === undefined ? '' : String(value));
  try {
    if (typeof headers.get === 'function') {
      const direct = headers.get(name);
      if (direct !== null && direct !== undefined) return pick(direct);
      const lower = headers.get(want);
      if (lower !== null && lower !== undefined) return pick(lower);
      return '';
    }
  } catch {
    /* 某些实现的 get 会抛错：继续走下面的兜底分支，不让读头把整条请求拖垮。 */
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === want) return pick(pair[1]);
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === want) return pick(headers[key]);
    }
  }
  return '';
}

/**
 * `Retry-After` → 需等待的毫秒数。合法形态有两种：秒数、HTTP-date。
 * @param {unknown} value 头值
 * @param {number|Date} [now] 当前时间
 * @returns {number|null} null 表示未提供或非法（调用方按「无信息」处理，不猜）
 */
export function parseRetryAfter(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000));
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.round(at - Number(now)));
}

/**
 * `X-RateLimit-Reset` → 距离重置时刻的毫秒数。
 *
 * GitHub / Gitea 的约定是 **epoch 秒**；部分实现返回毫秒，这里按数量级兼容
 * （> 1e11 视为毫秒），解析不了返回 null，不伪造 0。
 * @param {unknown} value 头值
 * @param {number|Date} [now] 当前时间
 * @returns {number|null}
 */
export function parseRateLimitReset(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const targetMs = n > 1e11 ? n : n * 1000;
  return Math.max(0, Math.round(targetMs - Number(now)));
}

/** 限流三件套归一（缺项一律 null，不假 0）。 */
export function parseRateLimitHeaders(headers, now = Date.now()) {
  const remainingRaw = readResponseHeader(headers, 'x-ratelimit-remaining');
  const remaining = remainingRaw === '' ? null : Number(remainingRaw);
  return {
    retryAfterMs: parseRetryAfter(readResponseHeader(headers, 'retry-after'), now),
    rateLimitResetMs: parseRateLimitReset(readResponseHeader(headers, 'x-ratelimit-reset'), now),
    rateLimitRemaining: Number.isFinite(remaining) ? remaining : null,
  };
}

/**
 * HTTP 错误分类。
 *
 * 与历史实现的差异：403 / 429 在带限流证据时归 `rate-limited`，让上层能区分
 * 「等 X 秒就行」与「真的没权限」；401 仍是 `unauthorized`（凭据无效/过期）。
 * 304 归 `not-modified`，语义是「无变化」而不是失败。
 * @returns {{reason:string, retryAfterMs:number|null, rateLimitResetMs:number|null, rateLimitRemaining:number|null}}
 */
export function classifyHttpError(status, headers = null, now = Date.now()) {
  const limits = parseRateLimitHeaders(headers, now);
  const code = Number(status) || 0;
  const limitEvidence = limits.rateLimitRemaining === 0
    || limits.rateLimitResetMs !== null
    || limits.retryAfterMs !== null;
  if (code === 304) return { reason: 'not-modified', ...limits };
  if (code === 401) return { reason: 'unauthorized', ...limits };
  if (code === 429) return { reason: 'rate-limited', ...limits };
  if (code === 403) return { reason: limitEvidence ? 'rate-limited' : 'forbidden', ...limits };
  if (code === 404) return { reason: 'not-found', ...limits };
  return { reason: 'http', ...limits };
}

/**
 * 给用户的错误摘要：明确区分「限流等 N 秒」与「权限不足」。
 *
 * 本文件被 i18n 守卫扫描，**不得内联中文文案**：这里只产出稳定的
 * `messageKey` + `messageParams`（UI 层用 `t(key, params)` 渲染），
 * `message` 是排障用的英文技术串，仅供日志，不当 UI 文案。
 */
export function describeGitError(status, headers = null, now = Date.now()) {
  const info = classifyHttpError(status, headers, now);
  const waitMs = Math.max(info.retryAfterMs ?? 0, info.rateLimitResetMs ?? 0);
  const seconds = waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : 0;
  const code = Number(status) || 0;
  let message = '';
  let messageKey = 'git.err.http';
  if (info.reason === 'rate-limited') {
    message = seconds ? `rate limited: retry in ${seconds}s` : 'rate limited: retry later or add a token';
    messageKey = seconds ? 'git.err.rateLimitedWait' : 'git.err.rateLimited';
  } else if (info.reason === 'unauthorized') {
    message = 'unauthorized: credential invalid or expired (401)';
    messageKey = 'git.err.unauthorized';
  } else if (info.reason === 'forbidden') {
    message = 'forbidden: insufficient permission (403)';
    messageKey = 'git.err.forbidden';
  } else if (info.reason === 'not-found') {
    message = 'not found: repository missing or not accessible (404)';
    messageKey = 'git.err.notFoundOrPrivate';
  } else if (info.reason === 'not-modified') {
    message = '';
    messageKey = 'git.err.notModified';
  } else {
    message = `request failed (HTTP ${code})`;
  }
  return {
    ...info,
    waitMs,
    seconds,
    message,
    messageKey,
    messageParams: { seconds, status: code },
  };
}

function reasonOf(status, network) {
  if (network) return 'network';
  return classifyHttpError(status, null).reason;
}

/**
 * 两个 SHA 是否指向同一提交。`normalizeLatestCommit` 会把 SHA 截到 12 位，
 * 因此按前缀比较；空值一律视为不同（不拿空串冒充一致）。
 */
function sameSha(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * 「最小读内容请求」端点：只取仓库根一层，用于私有仓读权限二级校验。
 * 放在本文件而不是 `core/git-site.js`：这是**本模块的校验细节**，不污染站点契约表。
 */
function minimalContentEndpoint(repo) {
  if (!repo?.ok) return '';
  const ref = encodeURIComponent(String(repo.ref || 'main'));
  const path = `${repo.owner}/${repo.repo}`;
  const host = String(repo.host || '').toLowerCase();
  if (repo.site === 'github') return `${githubApiBase(repo.host)}/repos/${path}/contents?ref=${ref}`;
  if (repo.site === 'gitee') return `https://gitee.com/api/v5/repos/${path}/contents?ref=${ref}`;
  if (repo.site === 'gitlab') {
    const project = encodeURIComponent(path);
    return `https://${host}/api/v4/projects/${project}/repository/tree?ref=${ref}&per_page=1`;
  }
  return `https://${host}/api/v1/repos/${path}/contents?ref=${ref}`;
}

export function createGitRemote({
  fetchImpl = null,
  timeoutMs = GIT_REMOTE_TIMEOUT_MS,
  getProxyUrl = null,
} = {}) {
  const f = resolveDefaultFetch(fetchImpl);
  const proxyOf = () => (typeof getProxyUrl === 'function' ? getProxyUrl() : '');

  async function request(url, { headers = {}, as = 'json', etag = '' } = {}) {
    if (!f) return { ok: false, reason: 'unsupported', status: 0, data: null };
    const controller = new AbortController();
    let timer = 0;
    try {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      /* 条件请求：带上 If-None-Match，304 直接复用本地缓存（不耗带宽、不计失败）。 */
      const condHeaders = etag ? { ...headers, 'If-None-Match': String(etag) } : headers;
      const startedAt = Date.now();
      const response = await f(applyProxy(url, proxyOf()), {
        headers: { Accept: as === 'json' ? 'application/json' : 'text/plain', ...condHeaders },
        signal: controller.signal,
        credentials: 'omit',
      });
      /* 304 必须在读 body 之前判：真的 304 没有实体，某些实现读 arrayBuffer 会抛错。 */
      if (response.status === 304) {
        const responseEtag = readResponseHeader(response.headers, 'etag');
        return {
          ok: true,
          notModified: true,
          status: 304,
          data: null,
          etag: responseEtag || String(etag || ''),
          headers: response.headers,
        };
      }
      /* 2026-11-15 用户实测「Git 可视化全乱码」：代理/宿主可能谎报 charset（如 latin1），
         `response.json()/text()` 会按头解码导致中文全碎。这里一律取字节流**强制 UTF-8** 解码，
         不信 Content-Type 的 charset。 */
      const bytes = await response.arrayBuffer().catch(() => null);
      const text = bytes === null ? '' : decodeUtf8(bytes);
      let data;
      if (as === 'json') {
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      } else {
        data = text;
      }
      const responseEtag = readResponseHeader(response.headers, 'etag');
      if (response.ok) {
        return { ok: true, status: response.status, data, etag: responseEtag, headers: response.headers };
      }
      /* 非 2xx：把限流线索一并回传，让上层能「跳到重置时刻」而不是盲目翻倍退避。 */
      const info = classifyHttpError(response.status, response.headers, startedAt);
      return {
        ok: false,
        reason: info.reason,
        status: response.status,
        data,
        etag: responseEtag,
        headers: response.headers,
        retryAfterMs: info.retryAfterMs,
        rateLimitResetMs: info.rateLimitResetMs,
        rateLimitRemaining: info.rateLimitRemaining,
      };
    } catch {
      return { ok: false, reason: 'network', status: 0, data: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function authed(url, repo, account) {
    const headers = account?.secret ? authHeaders(repo.site, account.secret) : {};
    return { url: withTokenQuery(repo.site, url, account?.secret), headers };
  }

  /**
   * 远端最新提交。抽成闭包函数而不是方法：`remoteManifest` 内部复用，
   * 且不会因调用方解构 `remote.latestCommit` 而丢 `this`。
   */
  async function latestCommitOf(repo, ref = '', account = null) {
    const target = resolveSite(repo, account);
    const base = commitsEndpoint(target, ref);
    if (!base) return { ok: false, reason: 'unsupported', commit: null };
    const { url, headers } = authed(base, target, account);
    const r = await request(url, { headers });
    if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, commit: null };
    return { ok: true, commit: normalizeLatestCommit(r.data), status: r.status };
  }

  /**
   * 读仓库内某个文件的文本。
   *
   * 通道顺序按凭据决定，任一路径失败都**回落另一条**：
   * - 有凭据：内容 API 优先（GitHub 的 raw 域名不接受 Authorization；
   *   且实测本机 `raw.githubusercontent.com` 会被连接重置，而 `api.github.com` 正常）；
   * - 无凭据：raw 优先（省 API 配额），raw 网络失败/401/403/404 时改走内容 API。
   */
  async function readFile(repo, ref, file, account = null, { etag = '' } = {}) {
    if (!repo?.ok) return { ok: false, reason: 'unsupported', text: '' };
    const target = resolveSite(repo, account);
    const secret = account?.secret || '';
    const apiUrl = contentEndpoint(target, ref, file);
    const rawUrl = remoteFileUrl(target, ref, file);

    const tryApi = async () => {
      if (!apiUrl) return null;
      const headers = {
        ...(secret ? authHeaders(target.site, secret) : {}),
        Accept: contentAcceptHeader(target),
      };
      return request(apiUrl, { headers, as: 'text', etag });
    };
    const tryRaw = async () => {
      if (!rawUrl) return null;
      const { url, headers } = authed(rawUrl, target, account);
      return request(url, { headers, as: 'text', etag });
    };

    const order = secret ? [['api', tryApi], ['raw', tryRaw]] : [['raw', tryRaw], ['api', tryApi]];
    let lastFail = { ok: false, reason: 'unsupported', text: '' };
    for (const [via, attempt] of order) {
      const r = await attempt();
      if (!r) continue;
      /* 304：内容没变，既不是失败也不消耗重试；回传新 ETag 供调用方继续缓存。 */
      if (r.notModified) return { ok: true, notModified: true, status: 304, etag: r.etag || etag, text: '', via };
      if (r.ok) return { ok: true, text: String(r.data || ''), status: r.status, via, etag: r.etag || '' };
      lastFail = {
        ok: false,
        reason: r.reason || reasonOf(r.status, false),
        status: r.status,
        text: '',
        etag: r.etag || '',
        retryAfterMs: r.retryAfterMs ?? null,
        rateLimitResetMs: r.rateLimitResetMs ?? null,
        rateLimitRemaining: r.rateLimitRemaining ?? null,
      };
      /* 限流已是「本轮到此为止」，再打第二条通道只会在同一配额上再撞一次。 */
      if (lastFail.reason === 'rate-limited') break;
    }
    return lastFail;
  }

  return {
    /**
     * 验证账号（PAT / 账密）。CORS 拦截与凭据错误要区分开。
     *
     * 第二级（可选）：传入 `repo` 时再验「对该仓库有读权限」——第一级 `/user` 通过
     * 但仓库不可读，是「测试通过、安装失败」的真实原因。不传 `repo` 时行为与历史完全一致。
     */
    async testAccount(account, repo = null) {
      if (!account?.secret) return { ok: false, reason: 'unauthorized', login: '' };
      const url = withTokenQuery(account.site, userEndpoint(account.site, account.host), account.secret);
      const headers = authHeaders(account.site, account.secret);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, login: '' };
      const login = normalizeUser(r.data).login;

      const parsed = repo && typeof repo === 'object' ? repo : null;
      if (!parsed?.ok) return { ok: true, login, status: r.status };

      const target = resolveSite(parsed, account);
      /* 仓库元信息：401 凭据无效 / 403 无权限 / 404 不存在或私有（GitHub 不泄露存在性）。 */
      const infoUrl = repoInfoEndpoint(target);
      if (!infoUrl) return { ok: true, login, status: r.status };
      const infoHeaders = account.secret ? authHeaders(target.site, account.secret) : {};
      const infoRes = await request(withTokenQuery(target.site, infoUrl, account.secret), { headers: infoHeaders });
      if (!infoRes.ok) {
        const detail = describeGitError(infoRes.status, infoRes.headers);
        return {
          ok: false,
          login,
          status: infoRes.status,
          reason: detail.reason,
          message: detail.message,
          messageKey: detail.messageKey,
          messageParams: detail.messageParams,
          retryAfterMs: detail.retryAfterMs,
          rateLimitResetMs: detail.rateLimitResetMs,
          stage: 'repo',
        };
      }
      /* 再验一次最小读内容：元信息可读但 contents 被禁（细粒度 token / 只读分支保护）。 */
      const contentUrl = minimalContentEndpoint(target);
      if (!contentUrl) return { ok: true, login, status: infoRes.status };
      const contentRes = await request(withTokenQuery(target.site, contentUrl, account.secret), { headers: infoHeaders });
      if (!contentRes.ok) {
        const detail = describeGitError(contentRes.status, contentRes.headers);
        return {
          ok: false,
          login,
          status: contentRes.status,
          reason: detail.reason,
          message: detail.message,
          messageKey: detail.messageKey,
          messageParams: detail.messageParams,
          retryAfterMs: detail.retryAfterMs,
          rateLimitResetMs: detail.rateLimitResetMs,
          stage: 'content',
        };
      }
      return { ok: true, login, status: contentRes.status, readable: true };
    },

    /** 列举远端分支。 */
    async listBranches(repo, account = null) {
      const target = resolveSite(repo, account);
      const base = branchesEndpoint(target);
      if (!base) return { ok: false, reason: 'unsupported', branches: [] };
      const { url, headers } = authed(base, target, account);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, branches: [] };
      return { ok: true, branches: normalizeBranches(r.data), status: r.status };
    },

    /** 仓库摘要。 */
    async repoInfo(repo, account = null) {
      const target = resolveSite(repo, account);
      const base = repoInfoEndpoint(target);
      if (!base) return { ok: false, reason: 'unsupported', info: null };
      const { url, headers } = authed(base, target, account);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, info: null };
      const info = normalizeRepoInfo(r.data);
      return { ok: true, info, status: r.status };
    },

    /** 远端最新提交（更新检查用）。 */
    async latestCommit(repo, ref = '', account = null) {
      return latestCommitOf(repo, ref, account);
    },

    /**
     * 取远端 manifest.json / package.json 文本（支持 master / package.json 智能回退，版本比对用）。
     *
     * 省流（2026-12-06 审计 D.3 缺口 1）：
     * - `options.knownSha`：先走 `commits?per_page=1` 只取 sha；未变 ⇒ 直接 `{ok:true, notModified:true, sha}`，
     *   **完全不拉 manifest**（GitHub 官方推荐做法，配额降一个数量级）。
     * - `options.etag`：拉 manifest 时带 `If-None-Match`；304 ⇒ `{ok:true, notModified:true, etag}`。
     * - 未传 options 时行为与历史完全一致（调用方一个都不改也不会坏）。
     *
     * @param {object} repo parseRepoUrl 产物
     * @param {string} [ref] 分支/标签
     * @param {object|null} [account]
     * @param {Function|null} [onFallback] 回退观测回调
     * @param {{etag?:string, knownSha?:string}} [options]
     */
    async remoteManifest(repo, ref = '', account = null, onFallback = null, options = {}) {
      /* 宽松兼容：允许把 options 直接当第 4 参传（不传回调时更顺手）。 */
      const opts = typeof onFallback === 'function'
        ? (options || {})
        : { ...(onFallback && typeof onFallback === 'object' ? onFallback : {}), ...(options || {}) };
      const cb = typeof onFallback === 'function' ? onFallback : null;
      const knownSha = String(opts.knownSha || '').trim();
      const etag = String(opts.etag || '').trim();
      const primaryRef = ref || repo.ref || 'main';

      /* ① 只比提交 sha：未变即返回，连 manifest 的字节都不下载。
         提交接口本身不可用（站点不支持 / 分页参数差异）时**继续走 manifest**：
         省流是优化，不能因为优化路径挂了就整条更新检查失效。 */
      if (knownSha) {
        const commitRes = await latestCommitOf(repo, primaryRef, account);
        /* 限流是「本轮到此为止」：此时再拉 manifest 只会再撞一次配额。 */
        if (!commitRes.ok && commitRes.reason === 'rate-limited') {
          return {
            ok: false,
            reason: 'rate-limited',
            status: commitRes.status || 0,
            text: '',
            usedRef: primaryRef,
            usedFile: 'manifest.json',
            sha: '',
          };
        }
        const remoteSha = String(commitRes.commit?.sha || '');
        if (commitRes.ok && sameSha(remoteSha, knownSha)) {
          return {
            ok: true,
            notModified: true,
            status: commitRes.status,
            text: '',
            sha: remoteSha,
            usedRef: primaryRef,
            usedFile: 'manifest.json',
          };
        }
      }

      let r = await readFile(repo, primaryRef, 'manifest.json', account, { etag });
      if (r.ok) {
        return { ...r, usedRef: primaryRef, usedFile: 'manifest.json', sha: '' };
      }

      /* 未显式指定分支且主分支 404 时，尝试回退 master 分支 */
      if (!ref && r.status === 404) {
        if (cb) cb({ ref: 'master', file: 'manifest.json' });
        const masterRes = await readFile(repo, 'master', 'manifest.json', account, { etag });
        if (masterRes.ok) return { ...masterRes, usedRef: 'master', usedFile: 'manifest.json', sha: '' };
      }

      /* 尝试回退 package.json 读取版本号 */
      if (r.status === 404) {
        const fallbackRef = primaryRef;
        if (cb) cb({ ref: fallbackRef, file: 'package.json' });
        const pkgRes = await readFile(repo, fallbackRef, 'package.json', account, { etag });
        if (pkgRes.ok) return { ...pkgRes, usedRef: fallbackRef, usedFile: 'package.json', sha: '' };
        if (!ref) {
          const pkgMaster = await readFile(repo, 'master', 'package.json', account, { etag });
          if (pkgMaster.ok) return { ...pkgMaster, usedRef: 'master', usedFile: 'package.json', sha: '' };
        }
      }

      return r;
    },


    /** 标签列表（只取最近 N 个，不拉全量历史）。 */
    async listTags(repo, account = null) {
      const target = resolveSite(repo, account);
      const base = tagsEndpoint(target);
      if (!base) return { ok: false, reason: 'unsupported', tags: [] };
      const { url, headers } = authed(base, target, account);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, tags: [] };
      return { ok: true, tags: normalizeTags(r.data), status: r.status };
    },

    /** 最近提交（分页上限由调用方给，默认 20 条）。 */
    async listCommits(repo, ref = '', account = null, { perPage = 20 } = {}) {
      const target = resolveSite(repo, account);
      const base = commitsEndpoint(target, ref, { perPage });
      if (!base) return { ok: false, reason: 'unsupported', commits: [] };
      const { url, headers } = authed(base, target, account);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, commits: [] };
      return { ok: true, commits: normalizeCommitList(r.data), status: r.status };
    },

    /** 单次提交的文件级 diff。 */
    async commitDetail(repo, sha, account = null) {
      const target = resolveSite(repo, account);
      const base = commitDetailEndpoint(target, sha);
      if (!base) return { ok: false, reason: 'unsupported', files: [] };
      const { url, headers } = authed(base, target, account);
      const r = await request(url, { headers });
      if (!r.ok) return { ok: false, reason: r.reason || reasonOf(r.status, false), status: r.status, files: [] };
      return { ok: true, files: normalizeCommitFiles(r.data), status: r.status };
    },

    /** 仓库内任意文件的原始文本（插件类型识别用）。 */
    async rawFile(repo, ref, file, account = null, options = {}) {
      return readFile(repo, ref, file, account, options);
    },
  };
}
