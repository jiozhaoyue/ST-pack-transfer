/**
 * 双通道派生源溯源与最早上游收束解析器 (Upstream Resolver)
 *
 * 核心机制（依蜂群推演与规范）：
 * 1. 通道一（当前本仓）：动态识别当前运行实例（从 Git origin、宿主 extension-sources 或 window.location 推导）；
 * 2. 通道二（官方上游）：动态收束至原始根仓库（通过 GitHub API source 字段递归反查根仓，
 *    离线或解析失败时回落内置默认仓 jiozhaoyue/ST-pack-transfer（offline-default），不读取 Git 历史）；
 * 3. upstream 坐标支持 remote/API 动态溯源，解析失败时回落内置默认仓（offline-default），
 *    provenance 字段如实区分「动态溯源」与「内置默认兜底」两种来源（见第 4 条与 G-34）；
 * 4. 离线静默降级（D-03/G-34）：离线或无法识别时如实输出 'unavailable'，绝不阻塞主路径。
 */

import { logger } from './logger.js';
/* 渠道**结构与配置**来自 KB 单一真源（`src/shared/kb/channels.json` 经 kb-codegen 编译）。
   本模块只负责把它与 GitHub 坐标拼成最终地址，绝不自己写死任何站点或频道编号。 */
import { KB_CHANNELS } from '../shared/kb/generated.js';

const DEFAULT_ROOT_OWNER = 'jiozhaoyue';
const DEFAULT_ROOT_REPO = 'ST-pack-transfer';

/**
 * GitHub 官方标识长度上限：owner ≤ 39、repo ≤ 100。
 * 超限直接判非法，避免超长 owner/repo 被拼进 API URL 造成 URL/日志膨胀。
 */
const MAX_OWNER_LENGTH = 39;
const MAX_REPO_LENGTH = 100;

/** 仅接受 GitHub 认可的 ASCII 标识，顺带排除中文 / 百分号编码 owner */
const VALID_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const VALID_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 把输入规范化为 new URL() 可解析的绝对 URL：带 scheme 原样返回；scp 风格 git@github.com:o/r 转 ssh URL */
function normalizeToAbsoluteUrl(raw) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  const scp = raw.match(/^[^@\s/]+@github\.com:([^\s]+)$/i);
  return scp ? `ssh://git@github.com/${scp[1]}` : null;
}

/** 规范化 GitHub 仓库 URL 为标准结构 */
export function parseGitHubUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const raw = url.trim();
  if (!raw) return null;

  const absolute = normalizeToAbsoluteUrl(raw);
  if (!absolute) return null;

  let parsed;
  try {
    parsed = new URL(absolute);
  } catch {
    return null;
  }

  // 严格主机名边界 + 禁端口：天然排除 :port、查询串、@userinfo、子域名
  if (parsed.hostname !== 'github.com' || parsed.port !== '') return null;
  if (!['http:', 'https:', 'ssh:', 'git+ssh:'].includes(parsed.protocol)) return null;
  // http(s) 携带 userinfo 视为注入，拒绝（scp 形态已转成 ssh，其 git@ 不受影响）
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && (parsed.username || parsed.password)) return null;

  // URL 解析器已归一化 .. 与 .；取 pathname 前两段作 owner/repo
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');

  // 长度上限 + ASCII 合法字符校验；尾部残留点不是合法仓库名
  if (owner.length > MAX_OWNER_LENGTH || repo.length > MAX_REPO_LENGTH) return null;
  if (!VALID_OWNER_RE.test(owner) || !VALID_REPO_RE.test(repo)) return null;
  if (repo.endsWith('.')) return null;

  return {
    owner,
    repo,
    url: `https://github.com/${owner}/${repo}`,
    docsUrl: `https://${owner}.github.io/${repo}/`,
    issuesUrl: `https://github.com/${owner}/${repo}/issues`,
  };
}

/**
 * 解析双通道仓库元数据
 * @param {object} options
 * @param {string} [options.currentRemoteUrl] 当前 Git origin 远端 URL
 * @param {string} [options.upstreamRemoteUrl] 当前 Git upstream 远端 URL
 * @param {string} [options.installedSourceUrl] 宿主扩展记录的实际安装 URL
 * @param {Function} [options.fetchFn] 自定义 HTTP fetch（便于测试注入与降级）
 * @returns {Promise<{
 *   current: { owner: string, repo: string, url: string, docsUrl: string, issuesUrl: string },
 *   upstream: { owner: string, repo: string, url: string, docsUrl: string, issuesUrl: string },
 *   isFork: boolean,
 *   provenance: string
 * }>}
 */
export async function resolveUpstreamChannels(options = {}) {
  const {
    currentRemoteUrl,
    upstreamRemoteUrl,
    installedSourceUrl,
    fetchFn = (typeof fetch !== 'undefined' ? fetch : null),
  } = options;

  // 1. 解析当前仓通道
  const detectedCurrent = parseGitHubUrl(currentRemoteUrl)
    || parseGitHubUrl(installedSourceUrl)
    || (typeof window !== 'undefined' && parseGitHubUrl(window.location?.href))
    || {
      owner: DEFAULT_ROOT_OWNER,
      repo: DEFAULT_ROOT_REPO,
      url: `https://github.com/${DEFAULT_ROOT_OWNER}/${DEFAULT_ROOT_REPO}`,
      docsUrl: `https://${DEFAULT_ROOT_OWNER}.github.io/${DEFAULT_ROOT_REPO}/`,
      issuesUrl: `https://github.com/${DEFAULT_ROOT_OWNER}/${DEFAULT_ROOT_REPO}/issues`,
    };

  let upstreamResult = null;
  let provenance = 'local-default';

  // 2. 检查本地显式 upstream remote
  const explicitUpstream = parseGitHubUrl(upstreamRemoteUrl);
  if (explicitUpstream) {
    upstreamResult = explicitUpstream;
    provenance = 'git-upstream-remote';
  }

  // 3. 在线动态反查（通过 GitHub API GET /repos/{owner}/{repo} 向上递归根 source）
  if (!upstreamResult && fetchFn && detectedCurrent.owner && detectedCurrent.repo) {
    let timeoutId = null;
    try {
      // 3 秒超时硬边界（D-03 静默降级）
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      timeoutId = controller ? setTimeout(() => controller.abort(), 3000) : null;

      let resp;
      try {
        resp = await fetchFn(`https://api.github.com/repos/${detectedCurrent.owner}/${detectedCurrent.repo}`, {
          headers: { Accept: 'application/vnd.github.v3+json' },
          signal: controller?.signal,
        });
      } finally {
        // 内层 finally：fetch 一旦 settle（成功/抛错/中止）立即释放定时器，
        // 不让 3 秒悬空定时器撑住事件循环，也不让响应体解析期间被误 abort（铁律 10）。
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      }

      if (resp && resp.ok) {
        const data = await resp.json();
        // 如果是 Fork，GitHub 自动在 source 字段提供最顶层最早上游根
        if (data.fork && data.source && data.source.html_url) {
          upstreamResult = parseGitHubUrl(data.source.html_url);
          // 仅当 source 真实解析成功才算动态溯源；解析失败（null）交由第 4 步托底为 offline-default，
          // 不得让 provenance 虚假停留在 'github-api-lineage'（G-34）。
          if (upstreamResult) provenance = 'github-api-lineage';
        } else if (!data.fork) {
          // 当前本身就是根仓
          upstreamResult = detectedCurrent;
          provenance = 'github-api-root';
        }
      }
    } catch (err) {
      // 离线/网络故障时降级但不静默：WARN 级别在默认阈值下可见（R-30），不阻断主路径
      logger.warn(`[upstream-resolver] GitHub API 动态溯源离线降级: ${err?.message || err}`);
    } finally {
      // 外层兜底：异常早于内层 try 建立定时器对照时，保证不遗留定时器
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    }
  }

  // 4. 离线/无网络时的权威托底通道（锁定官方最早上游根）
  //    provenance = 'offline-default' 如实标注：坐标来自内置默认仓，而非任何动态溯源结果（G-34）。
  if (!upstreamResult) {
    upstreamResult = {
      owner: DEFAULT_ROOT_OWNER,
      repo: DEFAULT_ROOT_REPO,
      url: `https://github.com/${DEFAULT_ROOT_OWNER}/${DEFAULT_ROOT_REPO}`,
      docsUrl: `https://${DEFAULT_ROOT_OWNER}.github.io/${DEFAULT_ROOT_REPO}/`,
      issuesUrl: `https://github.com/${DEFAULT_ROOT_OWNER}/${DEFAULT_ROOT_REPO}/issues`,
    };
    provenance = 'offline-default';
  }

  const isFork = (detectedCurrent.owner.toLowerCase() !== upstreamResult.owner.toLowerCase())
    || (detectedCurrent.repo.toLowerCase() !== upstreamResult.repo.toLowerCase());

  return {
    current: detectedCurrent,
    upstream: upstreamResult,
    isFork,
    provenance,
  };
}

/* ── 文档站地址与反馈渠道解析（零硬编码） ─────────────────────────────── */

/**
 * 把 Docs 站 slug 拼成真实地址。
 *
 * 为什么必须经本函数：错误码 → 文档页的映射（`task-diagnostics.ERROR_GUIDANCE`）
 * 只允许出现 slug（`restore` / `queue-and-logs` …），**绝不出现主机名**。
 * 站点根由 GitHub 坐标派生（`<owner>.github.io/<repo>/`），因此 fork 部署、
 * 上游迁移、离线兜底三条路径共用同一份解析逻辑，不会出现「代码里写死主仓地址、
 * 换仓后链接全 404」的漂移（G-25 单一真源 / D-14 安装来源唯一）。
 *
 * @param {string} docSlug 文档页 slug（不含语言后缀与 `.md`）
 * @param {{coords?: object, baseUrl?: string, lang?: string}} [options]
 *   - `coords`：`resolveUpstreamChannels()` 返回的 `current` / `upstream` 坐标，默认取 `upstream`；
 *   - `baseUrl`：显式覆盖站点根（设置项 / 外部配置可传），优先级最高；
 *   - `lang`：`'en'` 时拼 `include-base` 与英文页（中文页为默认语言，无后缀）。
 * @returns {string} 绝对地址；slug 非法时返回空串（调用方据此隐藏入口，不造假链接）
 */
export function resolveDocsUrl(docSlug, options = {}) {
  let slug = String(docSlug || '').trim().replace(/\.md$/, '');
  while (slug.startsWith('/')) slug = slug.slice(1);
  while (slug.endsWith('/')) slug = slug.slice(0, -1);
  // 只接受字母数字与连字符：既是 slug 规范，也天然排除 `../` 与绝对地址注入。
  if (!slug || !/^[a-z0-9-]+$/i.test(slug)) return '';

  const opts = options && typeof options === 'object' ? options : {};
  let base = typeof opts.baseUrl === 'string' ? opts.baseUrl.trim() : '';
  if (!base) {
    const coords = opts.coords && typeof opts.coords === 'object' ? opts.coords : null;
    const owner = coords && typeof coords.owner === 'string' ? coords.owner : '';
    const repo = coords && typeof coords.repo === 'string' ? coords.repo : '';
    if (owner && repo) base = `https://${owner}.github.io/${repo}/`;
  }
  if (!base) return '';
  if (!base.endsWith('/')) base += '/';
  const lang = String(opts.lang || '').toLowerCase();
  const suffix = lang.startsWith('en') ? '.en' : '';
  return `${base}${slug}${suffix}.html`;
}

/**
 * 解析反馈渠道（唯一入口；业务代码禁止自行拼接任何反馈地址）。
 *
 * 数据流：`channels.json`（结构与显式 url）→ `KB_CHANNELS`（编译产物）→ 本函数
 * → `{ id, kind, priority, recommended, url, labelKey, summaryKey, provenance }`。
 *
 * 约束与降级（纯前端优先 / G-34 不造假）：
 * 1. `origin: "derived"` 的渠道地址由 GitHub 坐标现算；坐标缺失时 `url` 为空串
 *    且 `provenance: "unavailable"`，UI 据此隐藏入口而不是给一个坏链接；
 * 2. `origin: "config"` 的渠道地址来自配置真源；配置里没有即视为不可用（不猜）；
 * 3. `labelKey` / `summaryKey` 是 i18n key（`kb.channel.<id>.label|summary`），
 *    文案一律经 locale 取值，本模块不持有任何自然语言；
 * 4. `override` 参数供设置项 / 外部配置覆盖（按 id 覆盖 url），覆盖后 `provenance`
 *    如实标注为 `override`。
 *
 * @param {object} [options]
 * @param {object} [options.coords] `resolveUpstreamChannels()` 的返回值，或单个坐标对象
 * @param {object} [options.override] 按渠道 id 覆盖的 url 表，如 `{ 'community-post': '...' }`
 * @param {Array} [options.channels] 测试注入用；默认 `KB_CHANNELS`
 * @returns {{
 *   channels: Array<{id: string, kind: string, priority: number, recommended: boolean,
 *     url: string, labelKey: string, summaryKey: string, provenance: string}>,
 *   recommended: object|null,
 *   provenance: string,
 *   available: boolean,
 * }}
 *   - `channels` 已按 priority 升序；`url` 为空串表示该渠道当前不可用（UI 必须隐藏，不给坏链接）；
 *   - `recommended` 是其中 `recommended:true` 且**可用**的那一个，没有则为 null；
 *   - 顶层 `provenance` 汇总：`derived` / `config` / `override` / `unavailable`；
 *   - `available` 为「至少有一个带可用 url 的渠道」。
 */
export function resolveFeedbackChannels(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const channels = Array.isArray(opts.channels) ? opts.channels : KB_CHANNELS;
  const coords = opts.coords && typeof opts.coords === 'object' ? opts.coords : null;
  // 双通道：默认取最早上游（权威文档与缺陷收束），次选当前仓。两者都缺则 derived 渠道不可用。
  const derivedCoords = (coords && coords.upstream) || (coords && coords.current) || coords;
  const override = opts.override && typeof opts.override === 'object' ? opts.override : {};

  const out = [];
  for (const channel of channels || []) {
    if (!channel || typeof channel !== 'object' || !channel.id) continue;
    const id = String(channel.id);
    let url = '';
    let provenance = 'unavailable';

    const overrideUrl = override[id];
    if (typeof overrideUrl === 'string' && overrideUrl.trim()) {
      url = overrideUrl.trim();
      provenance = 'override';
    } else if (channel.origin === 'config') {
      // 配置真源自带地址；缺失即不可用（不猜、不回落成别的站点）。
      url = typeof channel.url === 'string' ? channel.url.trim() : '';
      provenance = url ? 'config' : 'unavailable';
    } else if (channel.origin === 'derived') {
      const owner = derivedCoords && typeof derivedCoords.owner === 'string' ? derivedCoords.owner : '';
      const repo = derivedCoords && typeof derivedCoords.repo === 'string' ? derivedCoords.repo : '';
      if (owner && repo && channel.kind === 'github-issue') {
        url = `https://github.com/${owner}/${repo}/issues`;
        provenance = 'derived';
      }
      // 其余 derived 形态目前没有可派生地址：宁可不可用，也不拼一个猜测地址（G-34）。
    }

    out.push({
      id,
      kind: String(channel.kind || ''),
      priority: Number.isFinite(channel.priority) ? channel.priority : 100,
      recommended: channel.recommended === true,
      url,
      labelKey: `kb.channel.${id}.label`,
      summaryKey: `kb.channel.${id}.summary`,
      provenance,
    });
  }

  // 稳定排序：priority 升序，同优先级保持真源声明顺序（不依赖 sort 的稳定性假设）。
  const ordered = out
    .map((channel, index) => ({ channel, index }))
    .sort((a, b) => (a.channel.priority - b.channel.priority) || (a.index - b.index))
    .map((row) => row.channel);

  const usable = ordered.filter((channel) => channel.url);
  const recommended = usable.find((channel) => channel.recommended) || null;
  return {
    channels: ordered,
    recommended,
    provenance: recommended ? recommended.provenance : 'unavailable',
    available: usable.length > 0,
  };
}

