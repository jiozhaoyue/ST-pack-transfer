/**
 * 本插件更新日志（纯逻辑，无 DOM）。
 *
 * 数据源优先级：
 * 1. 构建期 `vite.config.js` 注入的 `__APP_CHANGELOG__`（完整 git 提交，最早→最新）；
 * 2. 宿主直装没有构建步骤时使用下面的发布摘要回退；仍可通过 GitHub API 补全。
 *
 * 用户 2026-11-17 裁定：
 * - 每次版本变化后自动弹更新说明，默认开启，可关闭「不再自动显示」；
 * - 设置页永远可以打开完整提交日志，**从新到旧**（最新在最上面）；
 * - 可切换「只看发布提交」。
 */

const FALLBACK_RELEASES = [
  {
    version: '1.0.2',
    date: '2026-12-15',
    title: '1.0.2：全面彻底移除文件名启发、修复 TT 包误判未识别、落盘存量自愈与扩展自动更新对齐',
    notes: [
      '彻底删除所有基于文件名的宿主布局猜测（detect.js 与 index.js），源包识别 100% 仅依据归档内部目录结构与清单内容。',
      '修复 TauriTavern（TT）包导入/云恢复被存成「未识别包」的多重断点：导入与云端恢复入库前先完成结构探测并落盘真实 layout；`toPackage` / `ensurePlan` 不再把 `' + "'unknown'" + '` 当作已声明布局锁死；页面启动自动复检并自愈存量 `unknown` 导入记录。',
      'TT 结构探测与转换链路对齐全形态：支持 Windows 反斜杠与 `./` 前缀、自定义 `data/<handle>/` 用户根、仅含 `data/extensions/third-party/` 或 `_cache`/`_css`/`_errors`/`_tauritavern` 子集包、单层外包装目录自动剥离，并修正 `PT_NATIVE` 精确判据防含 `format` 的清单误判。',
      '联动缺陷排查修复：`startAutoUpdateScheduler` 修正 `commit.commit.sha` 提取、`remoteManifest` 条件缓存与 `applyUpdate(ctx)` 对象参数解包；增量打包补全 `target` 目标声明；私有容器打包与导出回写补齐真实布局码。',
    ],
  },
  {
    version: '1.0.1',
    date: '2026-12-09',
    title: '1.0.1：扫码不再闪退、扩展列表单行收口、更新中心领先落后回归真实、CI 全量历史构建',
    notes: [
      '扫码摄像头闪退修复：取流改为显式分辨率与帧率约束，取帧按 640 边长等比缩放并复用同一画布，检测循环由满速 rAF 节流到约 12fps，移动端不再因每帧数十 MB 的读回而 OOM 崩溃。',
      '扩展管理换行修复：列表行与仓库 URL 列恢复单行不换行与省略号截断，桌面态不再每个扩展占三四行；手机态仍保持既定的最多两行布局。',
      '更新中心「落后 100 个提交」修复：三个 workflow 的 checkout 补 fetch-depth 0，构建期注入完整提交历史；同时新增本地快照不完整判定，浅克隆产物不再报虚假落后数字，改为如实提示无法比对。',
      '构建期更新日志回退表补全 1.0.1 与 1.0.0 条目，宿主直装无构建步骤时也有完整说明。',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-12-08',
    title: '1.0 正式版：同构去重收口、LAN 接收契约真接线、凭据脱敏补齐、弱 ETag 续传修复、教程浮层互斥',
    notes: [
      '同构去重收口：超时竞速唯一真源收敛到 core/async-utils，src/ui 三处独立实现全部改为委托，对外超时契约不变。',
      'LAN 接收契约真接线：createReceiveGuard / createSessionRegistry 从「仅测试覆盖」变为生产消费，字节未对齐绝不 finalize。',
      '凭据脱敏补齐 AWS SigV4：X-Amz-Signature、X-Amz-Security-Token、aws_secret_access_key 等在查询串/JSON/camelCase 各形态均被擦除。',
      '弱 ETag 续传修复：ETag 改从旧清单取并双侧归一，修复后第二次上传零上传，存量脏 ETag 可识别。',
      '教程浮层互斥修复：Esc 关不掉的阻断级缺陷消除，关闭依据从 hidden 属性改为 open 类。',
      '任务状态机契约落定：终态退休旧记录、generation 代次隔离，暂停续跑保留断点不再产生幽灵记录。',
      '占用条与调色板单一真源：usage-bar.js 为唯一实现，三处面板与扩展管理共用同一模型。',
      '39 条缺失文案键补齐，中英双语零缺键；390px 三联按钮不折行、不再裁切。',
      '扩展安装报告导出统一为唯一实现，字段口径固定为 generatedAt/total/ok/failed/results。',
      '全量单测 2457 passed / 0 failed；五道静态守卫全绿；文档站 32 页零死链。',
    ],
  },
  {
    version: '0.7.0',
    date: '2026-11-22',
    title: '回传严格拦截与单选、分卷识别修复、恢复门禁下沉、离线入口澄清与质量加固',
    notes: [
      '回传宿主严格拦截：包布局与宿主目录结构不兼容时整批拒绝并提示先转换，不再原样上传。',
      '回传改单选；分卷组（同 splitId）整组算一份一起回传。',
      '分卷包识别修复：split-manifest 新增 target 字段，旧包回退判定不再误报。',
      '恢复能力门禁下沉控制器层：插件态 ST/TT/PT 直调不再穿透按钮禁用。',
      '离线构建入口澄清：tooling 版为唯一生效入口，白屏修复经实跑验证。',
      '脱敏正则同源化：PEM 私钥规则全仓唯一真源。',
      'CSS 守卫解析加固与 no-bundler 测试补齐。',
      '四个零覆盖模块补测；恢复大 blob 用例耗时 6164ms 降至 10ms。',
      'UI：面板帮助入口修复、空态大屏居中、状态条对比度提升。',
      '文案告警收敛：同文案多条告警合并，68 处降至 46 条。',
    ],
  },
  {
    version: '0.6.0',
    date: '2026-11-18',
    title: '质量与正确性冲刺：分卷同源判定、续传修复、安全加固、全视口 UI 收口',
    notes: [
      '分卷阈值改按实测产物字节判定：可压缩内容不再过度切卷，分卷数更少更准。',
      '分卷改为懒描述符流水线：GB 级包转换峰值内存大幅下降，不再整包解压驻留。',
      '修复队列恢复路径丢失断点的问题：暂停后继续真的带着半成品，不再静默整包重做。',
      '修复云端全量快照同秒覆盖：同一秒内连续备份不再互相顶掉，快照不再静默丢失。',
      '局域网接收改批写 + 信用流控：弱盘快网下更稳，发送端消费 ACK 信用防积压。',
      '安全加固：包名、树节点、设置输入等多处用户可控内容补齐转义。',
      '删除失败不再静默报成功；Worker 加载失败有界兜底，不再永久挂死。',
      '扩展管理包侧「导出扩展清单」按钮修复：选中包后即可用，不再需要误触。',
      '云端列表渲染恢复：备份快照在界面可见、可一键恢复（此前渲染被误删）。',
      '计划预览与产物合成项一致化，新增预览↔产物一致性契约测试。',
      '全视口 UI 矩阵收口：页头控件高度同步、主题下拉可收缩、文案 107 处合规化。',
    ],
  },
  {
    version: '0.5.3',
    date: '2026-11-17',
    title: '双选完整/清单、智能建议、教程浮层修复、更新日志、队列与日志全量',
    notes: [
      '扩展完整 / 清单可同时点亮（双选），官方索引与私有清单同步记录 both。',
      '完整 / 清单建议更显眼：本插件与无远端/私有仓库建议完整，公开远端建议清单。',
      '移动端教程浮层改挂 document.body，不再被宿主滚动容器带到屏幕外。',
      '局域网互传二维码改用 ESM 编码器，不再依赖宿主全局 window.qrcode。',
      '新增更新日志自动弹窗与完整提交日志查看；日志默认 WARN，可切 DEBUG 全量。',
      '生成队列支持排队、暂停、继续、中断与排序。',
    ],
  },
  {
    version: '0.5.2',
    date: '2026-11-17',
    title: '逐扩展双模式、包内 Git 真提交与文档站样式',
    notes: ['逐扩展完整 / 清单模式；包内 .git 真实提交解析；文档站自定义模板。'],
  },
  {
    version: '0.5.1',
    date: '2026-11-16',
    title: '发布修补',
    notes: ['版本号与发布流程修补。'],
  },
  {
    version: '0.5.0',
    date: '2026-11-16',
    title: '正式版发布',
    notes: ['正式版发布、/docs 入口、教程文档跳转联动、CI 文档守卫。'],
  },
];

import { applyProxy } from './net-proxy.js';

export const CHANGELOG_PAGE_SIZE = 15;
export const CHANGELOG_SEEN_KEY = 'st-pack-transfer:seen-changelog-version';

/** 单页条数（GitHub 上限 100）与最多翻页数（防止异常仓库无限翻页）。 */
export const CLOUD_PAGE_SIZE = 100;
export const CLOUD_MAX_PAGES = 10;

/**
 * 从 GitHub API 拉取云端真实提交列表（从新到旧）。
 *
 * ## 为什么必须分页拉全量（2026-12-09 用户实测缺陷）
 *
 * 旧实现只请求一页 `per_page=100`。当本地快照有 303 条、云端窗口只有 100 条时，
 * 两侧取差集会把「本地在前 100 条之外」的 203 条全部算成「领先」，
 * 界面出现**「领先 303 个提交」这种虚假数字**——实际本地并没有领先，
 * 只是云端窗口没覆盖到它们。
 *
 * 同理，本地只有 1 条（浅克隆产物）时，云端 100 条会全被算成「落后」。
 * 两个方向的误判根因相同：**比对基准不完整**。
 *
 * 修法：按 GitHub 的 `page` 参数翻页，直到某一页不足 `CLOUD_PAGE_SIZE`
 * 或达到 `CLOUD_MAX_PAGES` 上限。这样两侧提交集合都接近全量，差集才有意义。
 * 若仍触及上限，返回值带 `truncated` 标记，UI 据此如实说明。
 */
export async function fetchCloudCommits({ proxyUrl = '', token = '', signal } = {}) {
  const headers = {
    Accept: 'application/vnd.github.v3+json',
    ...(token ? { Authorization: `token ${token}` } : {}),
  };

  const rows = [];
  let truncated = false;

  for (let page = 1; page <= CLOUD_MAX_PAGES; page += 1) {
    const targetUrl = 'https://api.github.com/repos/jiozhaoyue/ST-pack-transfer/commits'
      + `?per_page=${CLOUD_PAGE_SIZE}&page=${page}`;
    const finalUrl = applyProxy(targetUrl, proxyUrl);
    const res = await fetch(finalUrl, { headers, signal });
    if (!res.ok) {
      /* 第一页就失败必须抛错（用户以为在拉取，实则没有基准）；
         后续页失败保留已取到的部分并标记截断，不让整体作废。 */
      if (page === 1) throw new Error(`GitHub API HTTP ${res.status}: ${res.statusText}`);
      truncated = true;
      break;
    }
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) break;

    for (const item of data) {
      const sha = String(item?.sha || '').slice(0, 7);
      const date = String(item?.commit?.committer?.date || item?.commit?.author?.date || '').slice(0, 10);
      const message = String(item?.commit?.message || '').split(/\r?\n/)[0];
      const tagMatch = message.match(/\b(v?\d+\.\d+\.\d+)\b/);
      const releaseTag = tagMatch ? tagMatch[1] : undefined;
      const isRel = releaseTag || tagsOf(sha).length > 0;
      rows.push({
        sha,
        date,
        subject: message,
        release: isRel ? (releaseTag || tagsOf(sha)[0]) : undefined,
        tags: tagsOf(sha).length ? tagsOf(sha) : (releaseTag ? [releaseTag] : []),
      });
    }

    if (data.length < CLOUD_PAGE_SIZE) break;
    if (page === CLOUD_MAX_PAGES) truncated = true;
  }

  if (truncated) {
    /* 非枚举属性：不破坏既有数组消费方（paginateChangelog / renderRows）。 */
    try {
      Object.defineProperty(rows, 'truncated', { value: true, enumerable: false });
    } catch { /* 冻结环境忽略 */ }
  }
  return rows;
}

/**
 * 分页与排序处理（纯逻辑）：
 * 严格按照单窗 15 条懒加载，支持从新到旧与从旧到新，支持只看 Release。
 */
export function paginateChangelog(commits, { offset = 0, limit = CHANGELOG_PAGE_SIZE, sortOrder = 'desc', releaseOnly = false } = {}) {
  let list = Array.isArray(commits) ? [...commits] : [];
  if (releaseOnly) {
    list = list.filter((c) => (Array.isArray(c.tags) && c.tags.length) || c.release);
  }
  if (sortOrder === 'asc') {
    list.reverse();
  }
  const total = list.length;
  const page = list.slice(offset, offset + limit);
  const hasMore = offset + limit < total;
  return {
    items: page,
    total,
    offset,
    limit,
    hasMore,
    nextOffset: offset + limit,
  };
}

function parseCommitLine(line) {
  const text = String(line || '');
  const first = text.indexOf('|');
  const second = text.indexOf('|', first + 1);
  if (first <= 0 || second <= 0) return null;
  const sha = text.slice(0, first).trim();
  const date = text.slice(first + 1, second).trim();
  const subject = text.slice(second + 1).trim();
  if (!sha || !subject) return null;
  return { sha, date, subject };
}

/** 发布 tag（构建期 __APP_TAGS__ 注入；无构建环境返回空）。 */
function tagsOf(sha) {
  try {
    if (typeof __APP_TAGS__ !== 'undefined' && __APP_TAGS__ && sha) {
      const list = __APP_TAGS__[sha];
      return Array.isArray(list) ? [...list] : [];
    }
  } catch { /* 未注入 */ }
  return [];
}

/** 完整提交列表（最早→最新）。构建期注入优先。 */
export function changelogCommits() {
  if (typeof __APP_CHANGELOG__ !== 'undefined' && Array.isArray(__APP_CHANGELOG__)) {
    return __APP_CHANGELOG__
      .map(parseCommitLine)
      .filter(Boolean)
      .map((entry) => ({ ...entry, tags: tagsOf(entry.sha) }));
  }
  return [];
}

/** 更新说明：优先取最近提交，回退到发布摘要。 */
export function recentChangelog(limit = 30) {
  const commits = changelogCommits();
  if (commits.length) return commits.slice(-limit).reverse();
  const release = FALLBACK_RELEASES[0];
  return release.notes.map((subject, i) => ({
    sha: '', date: release.date, subject, release: release.version, index: i + 1,
  }));
}

/** 完整日志：构建期有注入就全量；**必须从新到旧**（2026-11-17 用户裁定）。 */
export function fullChangelog() {
  const commits = changelogCommits();
  if (commits.length) return commits.slice().reverse();
  return FALLBACK_RELEASES.flatMap((release) => release.notes.map((subject, index) => ({
    sha: '', date: release.date, subject: `v${release.version} · ${subject}`,
    release: index === 0 ? release.version : undefined,
    tags: index === 0 ? [`v${release.version}`] : [],
  })));
}

export function changelogReleases() {
  return FALLBACK_RELEASES.map((release) => ({ ...release, notes: [...release.notes] }));
}

/** 版本变化判定（纯函数，便于测试）。 */
export function shouldShowChangelog(seenVersion, currentVersion, enabled = true) {
  if (!enabled) return false;
  if (!currentVersion) return false;
  return String(seenVersion || '') !== String(currentVersion);
}

export function readSeenVersion(storage = null) {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    return store?.getItem?.(CHANGELOG_SEEN_KEY) || '';
  } catch { return ''; }
}

export function markSeenVersion(version, storage = null) {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    store?.setItem?.(CHANGELOG_SEEN_KEY, String(version || ''));
    return true;
  } catch { return false; }
}


/**
 * 从 GitHub API 拉取发布列表（用于更新中心 Stable / RC 真实分轨判定）。
 *
 * 策略：
 * 1. 优先请求 `/releases?per_page=30`（包含 prerelease 标记、发布日期、完整 Release Notes）；
 * 2. 若仓库尚未创建 GitHub Release，回退请求 `/tags?per_page=50` 并补齐 tag 链接与提交 SHA，
 *    确保只有 Git Tag 的仓库也能准确判定正式版 / 预览版轨道。
 *
 * @param {{proxyUrl?:string, token?:string, repo?:string, signal?:AbortSignal}} [opts]
 * @returns {Promise<Array<{tagName:string, version:string, prerelease:boolean, draft:boolean, publishedAt:string, body:string, htmlUrl:string, commitSha:string}>>}
 */
export async function fetchCloudReleases({
  proxyUrl = '',
  token = '',
  repo = 'jiozhaoyue/ST-pack-transfer',
  signal,
} = {}) {
  const slug = String(repo || 'jiozhaoyue/ST-pack-transfer').trim().replace(/^\/+|\/+$/g, '');
  const headers = {
    Accept: 'application/vnd.github.v3+json',
    ...(token ? { Authorization: `token ${token}` } : {}),
  };

  const relUrl = applyProxy(`https://api.github.com/repos/${slug}/releases?per_page=30`, proxyUrl);
  const res = await fetch(relUrl, { headers, signal });
  if (!res.ok) {
    throw new Error(`GitHub Releases API HTTP ${res.status}: ${res.statusText}`);
  }
  const raw = await res.json();
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > 0) {
    return list
      .filter((r) => r && typeof r === 'object' && !r.draft && String(r.tag_name || '').trim())
      .map((r) => {
        const tagName = String(r.tag_name || '').trim();
        return {
          tagName,
          version: tagName.replace(/^v/i, ''),
          prerelease: r.prerelease === true,
          draft: false,
          publishedAt: String(r.published_at || r.created_at || '').slice(0, 10),
          body: String(r.body || ''),
          htmlUrl: String(r.html_url || `https://github.com/${slug}/releases/tag/${encodeURIComponent(tagName)}`),
          commitSha: String(r.target_commitish || '').match(/^[0-9a-f]{7,40}$/i) ? String(r.target_commitish) : '',
        };
      });
  }

  /* 仓库尚无 Release 对象时，回退读 Tags 列表，避免正式版轨道恒报无发布。 */
  const tagUrl = applyProxy(`https://api.github.com/repos/${slug}/tags?per_page=50`, proxyUrl);
  const tagRes = await fetch(tagUrl, { headers, signal });
  if (!tagRes.ok) return [];
  const tags = await tagRes.json();
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((item) => item && String(item.name || '').trim())
    .map((item) => {
      const tagName = String(item.name || '').trim();
      return {
        tagName,
        version: tagName.replace(/^v/i, ''),
        prerelease: /-/.test(tagName),
        draft: false,
        publishedAt: '',
        body: '',
        htmlUrl: `https://github.com/${slug}/releases/tag/${encodeURIComponent(tagName)}`,
        commitSha: String(item.commit?.sha || ''),
      };
    });
}
