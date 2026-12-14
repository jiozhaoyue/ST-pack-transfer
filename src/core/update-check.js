/**
 * 更新中心纯逻辑（无 DOM、无网络、无 git 命令）。
 *
 * ## 来源声明（必须保留，2026-12-09 用户明令）
 *
 * 本模块的**三档通道（ring）语义、状态机状态集、以及「当前 → 目标」版本对比**
 * 移植自 Luker 的更新中心实现：
 *
 * - `public/scripts/update-center.js`
 *   （`VALID_RINGS` / `ACTIONABLE_STATUSES` / `buildTransitionPill()` /
 *   `getHeaderDescriptor()` / `getPrimaryActionMeta()`）
 * - `public/scripts/semver.js`（`parseSemverLikeVersion` / `compareSemver`）
 *
 * Luker 以 AGPL-3.0-or-later 发布，版权归 FunnyCups（https://github.com/funnycups）。
 * 本仓同为 AGPL-3.0-or-later，许可兼容。完整来源与条款见
 * `THIRD-PARTY-NOTICES.md` 与 `docs/dev/DEVELOPER-GUIDE.md` 的「三方来源」章节。
 *
 * ## 更新的执行路径（2026-12-09 用户明令，不得违反）
 *
 * 本模块**不执行任何更新**，只做判定与文案。真正的更新一律走插件内**统一更新通道**
 * `workbench-view.js` 的 `updateInstalledExtension()`：
 *
 * 1. 有远端地址 → `actions.installExtensions([...], { replace: true })`（可指定 ref/分支）
 * 2. 无远端地址 → 才退到宿主原生 `actions.updateExtension()`（`/api/extensions/update`）
 * 3. 全部经 `queueExtMutation` 串行化
 *
 * 即在插件里，**所有扩展的更新都汇进这一条通道**；更新中心只是它的一个入口。
 * 严禁绕过它直接打宿主端点。
 *
 * ## 三档是怎么分出来的（对齐 Luker）
 *
 * Luker 的长驻分支只有一条，版本由 tag 表达，所以「正式 / 预览 / 开发」不是分支，
 * 而是 **ring 选择 + pre-release 是否参与比较**：
 *
 * - `release`    → 只认无 pre-release 标识的正式版（对应 Luker 关闭 pre-release 检查）
 * - `prerelease` → 额外接受 `-beta` / `-rc` 等预发布（对应 Luker 打开该开关）
 * - `dev`        → 额外接受 `-dev` / `-nightly` / `-alpha` 等开发版，并显示提交 sha
 */

/* ────────────────── 通道与状态常量（对齐 Luker） ────────────────── */

/** 三档通道。与 Luker `VALID_RINGS` 同集合。 */
export const UPDATE_RINGS = Object.freeze(['release', 'prerelease', 'dev']);

/** 需要用户动作的状态。与 Luker `ACTIONABLE_STATUSES` 同集合。 */
export const ACTIONABLE_STATUSES = Object.freeze([
  'update_available',
  'can_switch_target',
  'revision_unknown',
]);

/**
 * 领先/落后比对使用的单侧条目上限（供 UI 与 `compareCommits` 共用，避免两处口径漂移）。
 *
 * 取值须与 `changelog.js` 的分页拉取上限一致：云端最多取 `CLOUD_PAGE_SIZE × CLOUD_MAX_PAGES`
 * 条，此处按同一量级设上限，使「窗口截断」判定与真实拉取能力对齐。
 */
export const CLOUD_COMPARE_LIMIT = 1000;

/** 归一 ring 值；非法值返回 null（对齐 Luker `normalizeRing`）。 */
export function normalizeRing(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return UPDATE_RINGS.includes(normalized) ? normalized : null;
}

/* ────────────────── semver（移植自 Luker src/semver.js） ────────────────── */

/**
 * 解析类 semver 版本串。忽略前缀 `v` 与 build metadata（`+...`）。
 * @param {string} input
 * @returns {{core:number[], prerelease:Array<number|string>|null}|null}
 */
export function parseSemverLikeVersion(input) {
  const raw = String(input || '').trim().replace(/^v/i, '');
  const match = raw.match(/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) return null;

  const core = match[1].split('.').map((segment) => Number(segment));
  if (core.some((segment) => !Number.isInteger(segment) || segment < 0)) return null;

  const prerelease = match[2]
    ? match[2]
      .split('.')
      .filter(Boolean)
      .map((identifier) => (/^\d+$/.test(identifier) ? Number(identifier) : identifier))
    : null;

  return { core, prerelease };
}

/** 按段比较数字数组，缺位补 0（`1.0` 与 `1.0.0` 相等）。 */
function compareNumericSegments(a, b) {
  const maxLength = Math.max(a?.length || 0, b?.length || 0);
  for (let i = 0; i < maxLength; i += 1) {
    const av = a?.[i] ?? 0;
    const bv = b?.[i] ?? 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

/**
 * 比较 pre-release 标识段，语义遵循 semver 2.0.0 第 11 条：
 * 数字标识低于字母标识；数字按数值；字母按 ASCII；前缀短者低。
 */
function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  /* 无 pre-release 的版本高于任何 pre-release（11.3）。 */
  if (!a) return 1;
  if (!b) return -1;

  const maxLength = Math.max(a.length, b.length);
  for (let i = 0; i < maxLength; i += 1) {
    const av = a[i];
    const bv = b[i];
    /* 前缀短者低（11.4.4）。 */
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    const aNum = typeof av === 'number';
    const bNum = typeof bv === 'number';
    if (aNum && bNum) {
      if (av > bv) return 1;
      if (av < bv) return -1;
      continue;
    }
    /* 数字标识低于字母标识（11.4.3）。 */
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    const as = String(av);
    const bs = String(bv);
    if (as > bs) return 1;
    if (as < bs) return -1;
  }
  return 0;
}

/**
 * 比较两个版本串。无法解析的一方按「更低」处理，保证不抛错。
 * @param {string} a
 * @param {string} b
 * @returns {number} `>0` 表示 a 更新，`<0` 表示 b 更新，`0` 表示相等
 */
export function compareSemver(a, b) {
  const pa = parseSemverLikeVersion(a);
  const pb = parseSemverLikeVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  const core = compareNumericSegments(pa.core, pb.core);
  if (core !== 0) return core;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** 是否为 pre-release 版本。 */
export function isPrerelease(version) {
  const parsed = parseSemverLikeVersion(version);
  return !!(parsed && parsed.prerelease);
}

/** 从候选 tag 中挑最高版本（跳过不可解析的）。 */
export function pickHighestTag(tags) {
  const list = Array.isArray(tags) ? tags : [];
  let best = '';
  for (const tag of list) {
    const name = String(tag || '');
    if (!parseSemverLikeVersion(name)) continue;
    if (!best || compareSemver(name, best) > 0) best = name;
  }
  return best;
}

/* ────────────────── ring 归属判定 ────────────────── */

/**
 * 某版本是否属于指定 ring。
 *
 * 与 Luker 的对应：Luker 用 `includePrerelease` 二元开关决定 pre-release 是否参与
 * 比较；本函数把它展开成三档，语义是它的严格超集。
 *
 * @param {string} version
 * @param {'release'|'prerelease'|'dev'} ring
 * @returns {boolean}
 */
export function belongsToRing(version, ring = 'release') {
  const parsed = parseSemverLikeVersion(version);
  if (!parsed) return false;
  /* 正式版对所有 ring 可见。 */
  if (!parsed.prerelease) return true;

  const idents = parsed.prerelease.map((x) => String(x).toLowerCase());
  const isDevOnly = idents.some((id) => ['dev', 'nightly', 'alpha', 'snapshot', 'canary'].includes(id));

  if (ring === 'release') return false;
  if (ring === 'prerelease') return !isDevOnly;
  return true;
}

/**
 * 在候选 tag 中按 ring 挑最高版本。
 * @param {string[]} tags
 * @param {'release'|'prerelease'|'dev'} ring
 * @returns {{tag:string, version:string}|null}
 */
export function selectRing(tags, ring = 'release') {
  const list = (Array.isArray(tags) ? tags : []).map((t) => String(t || '')).filter(Boolean);
  const eligible = list.filter((tag) => belongsToRing(tag, ring));
  const best = pickHighestTag(eligible);
  if (!best) return null;
  return { tag: best, version: best.replace(/^v/i, '') };
}

/* ────────────────── 「当前 → 目标」对比（移植 Luker buildTransitionPill） ────────────────── */
/** 版本展示串：优先 tag，其次版本号。 */
function versionLabel(version, tag = null) {
  const v = String(version || '').trim();
  const t = String(tag || '').trim();
  if (v && t && t !== `v${v}` && t !== v) return `${v} (${t})`;
  return v || t;
}

/**
 * 构造「当前 → 目标」过渡串。
 *
 * 对应 Luker `buildTransitionPill()`：
 * - `dev` ring（非 npm 部署）比较 **revision 短 sha**，因为开发版没有稳定版本号；
 * - 其他 ring 比较**版本号**。
 *
 * 注意：这里**不产出任何「落后 N 个提交」的数字**——Luker 更新中心本身也不显示
 * 该数字，它显示的是 sha/版本对比。宿主扩展端点同样不返回计数。
 * 编造数字属于虚假信息，明确禁止。
 *
 * @param {object} input
 * @param {'release'|'prerelease'|'dev'} input.ring
 * @param {{version?:string, tag?:string, tagName?:string, revision?:string}} input.current
 * @param {{version?:string, tag?:string, tagName?:string, revision?:string}|null} input.target
 * @param {string} input.status
 * @returns {string}
 */
export function buildTransition(input = {}) {
  const ring = normalizeRing(input.ring) || 'release';
  const current = input.current || {};
  const target = input.target || null;
  const status = String(input.status || '');
  const actionable = ACTIONABLE_STATUSES.includes(status);

  const curRev = String(current.revision || '').trim();
  const targetRev = String(target?.revision || '').trim();

  if (ring === 'dev') {
    if (curRev && targetRev && actionable && curRev !== targetRev) {
      return `${curRev} → ${targetRev}`;
    }
    return curRev || targetRev || '';
  }

  const curVer = versionLabel(current.version, current.tag);
  const targetVer = target ? versionLabel(target.version, target.tagName || target.tag) : '';
  if (curVer && targetVer && actionable) {
    return `${curVer} → ${targetVer}`;
  }
  return curVer || targetVer || '';
}

/* ────────────────── 状态判定 ────────────────── */

/**
 * 由宿主原生结果判定状态。
 *
 * 输入取自 `GET/POST /api/extensions/version` 的返回
 * （经 `host-bridge.js` 的 `readHostExtensionGit()`）：
 * `{ currentBranchName, currentCommitHash, isUpToDate, remoteCommitHash, remoteUrl }`。
 *
 * 判定顺序严格对齐 Luker 的语义：
 * 1. 历史丢失（`currentCommitHash` 为空）→ `revision_unknown`（Luker 同名状态）
 * 2. `isUpToDate === true` → `up_to_date`
 * 3. 远端 sha 未知 → `revision_unknown`
 * 4. 两侧 sha 不同 → `update_available`
 *
 * @param {object} input
 * @param {{currentBranchName?:string, currentCommitHash?:string, isUpToDate?:boolean, remoteCommitHash?:string, remoteUrl?:string}|null} input.version
 * @param {Array<{name:string, commit?:string, current?:boolean, label?:string}>} [input.branches]
 * @param {string} [input.localVersion]
 * @param {'release'|'prerelease'|'dev'} [input.ring]
 * @returns {{
 *   status:'up_to_date'|'update_available'|'revision_unknown'|'can_switch_target',
 *   ring:string, localVersion:string, branch:string,
 *   current:{version:string, tag:string, revision:string},
 *   target:{version:string, tag:string, revision:string}|null,
 *   transition:string,
 *   branches:Array<{name:string, commit:string, current:boolean, label:string}>,
 *   actionable:boolean, reason:string
 * }}
 */
export function describeUpdateStatus(input = {}) {
  const v = input.version && typeof input.version === 'object' ? input.version : null;
  const ring = normalizeRing(input.ring) || 'release';
  const localVersion = String(input.localVersion || '');
  const branchesRaw = Array.isArray(input.branches) ? input.branches : [];

  const branches = branchesRaw
    .filter((row) => row && typeof row === 'object' && String(row.name || '').trim())
    .map((row) => ({
      name: String(row.name || ''),
      commit: String(row.commit || ''),
      current: row.current === true,
      label: String(row.label || row.name || ''),
    }));

  const branch = String(v?.currentBranchName || '');
  const currentCommit = String(v?.currentCommitHash || '');
  const remoteCommit = String(v?.remoteCommitHash || '');

  const current = {
    version: localVersion,
    tag: localVersion ? `v${localVersion.replace(/^v/i, '')}` : '',
    revision: currentCommit.slice(0, 8),
  };
  const target = remoteCommit
    ? { version: '', tag: '', revision: remoteCommit.slice(0, 8) }
    : null;

  const base = {
    ring,
    localVersion,
    branch,
    current,
    branches,
  };

  /* 1. 历史丢失：宿主回空串（非 git 安装 / 浅克隆无 ref）。如实报未知。 */
  if (!currentCommit) {
    return {
      ...base,
      status: 'revision_unknown',
      target,
      transition: buildTransition({ ring, current, target, status: 'revision_unknown' }),
      actionable: true,
      reason: 'history-lost',
    };
  }

  /* 2. 宿主判定已最新：不越权改写。 */
  if (v?.isUpToDate === true) {
    return {
      ...base,
      status: 'up_to_date',
      target,
      transition: buildTransition({ ring, current, target, status: 'up_to_date' }),
      actionable: false,
      reason: 'host-says-up-to-date',
    };
  }

  /* 3. 远端 sha 未知 ⇒ 无法判定，按未知处理。 */
  if (!remoteCommit) {
    return {
      ...base,
      status: 'revision_unknown',
      target: null,
      transition: buildTransition({ ring, current, target: null, status: 'revision_unknown' }),
      actionable: true,
      reason: 'no-remote-commit',
    };
  }

  /* 4. 两侧 sha 不同 ⇒ 有更新。 */
  const differs = currentCommit !== remoteCommit;
  const targetWithLinks = target
    ? {
      ...target,
      /* dev 通道的「查看提交对比」直链：全部由宿主 remoteUrl 拼出，不含硬编码仓库。 */
      compareUrl: buildCompareUrl(v?.remoteUrl, currentCommit, remoteCommit),
      htmlUrl: String(v?.remoteUrl || '').trim().replace(/\.git$/i, ''),
    }
    : null;
  return {
    ...base,
    status: differs ? 'update_available' : 'up_to_date',
    target: targetWithLinks,
    transition: buildTransition({
      ring, current, target: targetWithLinks, status: differs ? 'update_available' : 'up_to_date',
    }),
    actionable: differs,
    reason: differs ? 'commit-differs' : 'commit-same',
  };
}

/**
 * 页头描述（标题 + 语义色）。对齐 Luker `getHeaderDescriptor()` 的状态集，
 * 但只保留本插件实际会出现的状态。
 *
 * @param {string} status
 * @returns {{titleKey:string, tone:''|'info'|'warn'|'danger'}}
 */
export function headerDescriptor(status) {
  switch (status) {
    case 'checking':
      return { titleKey: 'updCenter.checking', tone: 'info' };
    case 'update_available':
      return { titleKey: 'updCenter.available', tone: '' };
    case 'can_switch_target':
      return { titleKey: 'updCenter.switchVersion', tone: 'warn' };
    case 'up_to_date':
      return { titleKey: 'updCenter.upToDate', tone: '' };
    case 'revision_unknown':
      return { titleKey: 'updCenter.revisionUnknown', tone: 'info' };
    case 'error':
      return { titleKey: 'updCenter.checkFailed', tone: 'danger' };
    case 'running':
      return { titleKey: 'updCenter.running', tone: 'info' };
    case 'completed':
      return { titleKey: 'updCenter.completed', tone: '' };
    default:
      return { titleKey: 'updCenter.checkFailed', tone: 'danger' };
  }
}

/**
 * 宿主是否支持原生扩展 Git 端点（决定更新中心入口是否可见）。
 * ST 与 Luker 都有 `/api/extensions/*` 系列；TT / PT 未见官方记载，按不支持处理。
 * @param {string} platform detectHost() 返回值
 * @returns {boolean}
 */
export function supportsNativeUpdate(platform) {
  const p = String(platform || '').toLowerCase();
  return p === 'st' || p === 'luker';
}

/* ────────────────── 底部按钮与跳转链接（移植 Luker renderFooter / getFooterLinkMeta） ────────────────── */

/**
 * 次级按钮文案：有可执行动作时是「稍后」，否则是「关闭」。
 *
 * 对应 Luker `renderFooter()`：
 * ```js
 * const isActionable = ACTIONABLE_STATUSES.has(modalState);
 * const secondaryLabel = isActionable ? tr('Later') : tr('Close');
 * ```
 *
 * 语义差别很重要：「稍后」意味着**这次先不更新，但更新仍然存在**；
 * 「关闭」意味着没有待办。两者混用会让用户误以为已经处理完。
 *
 * @param {string} status
 * @returns {{labelKey:string, isActionable:boolean}}
 */
export function secondaryActionLabel(status) {
  const isActionable = ACTIONABLE_STATUSES.includes(String(status || ''));
  return {
    labelKey: isActionable ? 'updCenter.later' : 'modal.close',
    isActionable,
  };
}

/**
 * 底部跳转链接：按 ring 与可用 URL 决定去哪看详情。
 *
 * 对应 Luker `getFooterLinkMeta()`：
 * - dev 且有 compareUrl → 「查看提交对比」（View commit diff）
 * - dev → 「查看提交」（View commits）
 * - 其他 → 「查看发布页」（View release page）
 *
 * @param {object} input
 * @param {'release'|'prerelease'|'dev'} input.ring
 * @param {{compareUrl?:string, htmlUrl?:string}} [input.target]
 * @param {string} [input.actionUrl]
 * @returns {{url:string, labelKey:string}|null}
 */
export function footerLinkMeta(input = {}) {
  const ring = normalizeRing(input.ring) || 'release';
  const target = input.target || {};
  const compareUrl = String(target.compareUrl || '').trim();
  const htmlUrl = String(target.htmlUrl || '').trim();
  const actionUrl = String(input.actionUrl || '').trim();

  if (ring === 'dev' && compareUrl) {
    return { url: compareUrl, labelKey: 'updCenter.viewCommitDiff' };
  }
  if (ring === 'dev' && htmlUrl) {
    return { url: htmlUrl, labelKey: 'updCenter.viewCommits' };
  }
  if (htmlUrl) {
    return { url: htmlUrl, labelKey: 'updCenter.viewReleasePage' };
  }
  if (actionUrl) {
    return { url: actionUrl, labelKey: 'updCenter.viewReleasePage' };
  }
  return null;
}

/**
 * 由仓库地址与两侧 sha 构造提交对比 URL（供 dev 通道「查看提交对比」用）。
 *
 * 之所以自己拼而不是依赖宿主动手：宿主 `version` 端点只回 `remoteUrl`，
 * 不回 compareUrl。拼装规则沿用 GitHub/Gitee/GitLab 的公共约定
 * `.../compare/<base>...<head>`，因此不引入任何仓库地址硬编码——
 * 全部来自宿主返回的 `remoteUrl`。
 *
 * @param {string} remoteUrl 宿主返回的 remoteUrl
 * @param {string} baseSha 当前提交
 * @param {string} headSha 远端提交
 * @returns {string} 无法构造时返回空串
 */
export function buildCompareUrl(remoteUrl, baseSha, headSha) {
  /* 顺序要紧：先剥末尾斜杠，再剥 .git —— 反过来 `.../r.git/` 会留下 `.git`。
     踩过：`https://github.com/o/r.git/` 曾拼出 `/r.git/compare/...`。 */
  const url = String(remoteUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const base = String(baseSha || '').trim();
  const head = String(headSha || '').trim();
  if (!url || !base || !head) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  } catch {
    return '';
  }
  return `${url}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
}

/* ────────────────── 本地 vs 云 Git 的领先 / 落后（对齐 GitHub compare 语义） ────────────────── */

/**
 * 归并短 sha 到可比较形式。
 *
 * 本地快照来自构建期 `git log`（7 位），云端来自 GitHub API（本项目同样截 7 位）。
 * 两者长度可能不一，故按「短者是长者的前缀」判定同一提交——这与 git 自身
 * 对短 sha 的解析规则一致，不做任何猜测性模糊匹配。
 */
function shaKey(value) {
  return String(value || '').trim().toLowerCase();
}

function sameCommit(a, b) {
  const x = shaKey(a);
  const y = shaKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  /* 仅当前缀关系成立才算同一提交；长度差超过 32 位时不再视作同一提交（防误判）。 */
  if (Math.abs(x.length - y.length) > 32) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * 计算本地与云端两侧的领先 / 落后提交数，语义对齐 GitHub compare。
 *
 * ## 为什么是「领先」「落后」两个数而不是一个
 *
 * GitHub 的 compare 给出 `ahead_by` 与 `behind_by`：
 * - **ahead**：本地有、云端没有的提交（本地领先）
 * - **behind**：云端有、本地没有的提交（本地落后）
 *
 * 两者独立计算，不能互相抵消。用户要求「几个提交领先，落后，分开算」正是这个语义。
 *
 * ## 已知边界（必须如实标注，不得掩盖）
 *
 * 云端列表只取最近 N 条（默认 100，见 `fetchCloudCommits`）。若本地历史远长于 N，
 * 则「本地在前 N 条之外」的提交无法被云端列表证实，会被计入 ahead —— 这在数学上
 * 是对的（云端确实没有这些条目），但**不代表这些提交是新功能**。因此返回值带
 * `truncated` 标记，UI 必须据此提示「基于最近 N 条比对」。
 *
 * @param {Array<{sha:string}>} localCommits 本地提交（顺序无关）
 * @param {Array<{sha:string}>} cloudCommits 云端提交（顺序无关）
 * @param {{limit?:number}} [options]
 * @returns {{
 *   ahead:number, behind:number, common:number,
 *   aheadCommits:Array<object>, behindCommits:Array<object>,
 *   truncated:boolean, limit:number
 * }}
 */
export function compareCommits(localCommits, cloudCommits, options = {}) {
  const local = Array.isArray(localCommits) ? localCommits.filter((r) => r && shaKey(r.sha)) : [];
  const cloud = Array.isArray(cloudCommits) ? cloudCommits.filter((r) => r && shaKey(r.sha)) : [];
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 100;

  /* 逐条匹配（提交量级是百，O(n²) 前缀比较远快于建索引后仍要处理前缀关系）。 */
  const cloudMatched = new Set();
  const localMatched = new Set();
  let common = 0;

  for (let i = 0; i < local.length; i += 1) {
    for (let j = 0; j < cloud.length; j += 1) {
      if (cloudMatched.has(j)) continue;
      if (sameCommit(local[i].sha, cloud[j].sha)) {
        cloudMatched.add(j);
        localMatched.add(i);
        common += 1;
        break;
      }
    }
  }

  const aheadCommits = local.filter((_, i) => !localMatched.has(i));
  const behindCommits = cloud.filter((_, j) => !cloudMatched.has(j));

  return {
    ahead: aheadCommits.length,
    behind: behindCommits.length,
    common,
    aheadCommits,
    behindCommits,
    /* 任一侧已达上限即视为可能截断：两侧都可能还有更早的条目未参与比对。 */
    truncated: local.length >= limit || cloud.length >= limit,
    limit,
  };
}

/**
 * 把领先/落后对比结果格式化成一行摘要（UI 与测试共用，避免两处口径漂移）。
 *
 * 措辞刻意区分「领先」「落后」两个方向，不合并成一个「差异数」——
 * 合并会让用户无法判断自己是不是有本地提交没推上去。
 *
 * @param {{ahead:number, behind:number, truncated?:boolean, limit?:number}} result
 * @param {(key:string, params?:object)=>string} t
 * @returns {string}
 */
export function formatCompareSummary(result, t) {
  const r = result || {};
  /* 基准不完整时不得输出任何数字；按具体原因如实归因，
     不再把云端截断 / 云端为空 / 无共同祖先一律说成「本地快照是浅克隆」。 */
  if (r.incompleteLocal || r.incompleteReason) {
    if (r.incompleteReason === 'cloud-truncated') return t('updCenter.cloudTruncated');
    if (r.incompleteReason === 'cloud-empty') return t('updCenter.noRemote');
    if (r.incompleteReason === 'no-common-ancestor') return t('updCenter.revisionUnknown');
    return t('updCenter.compareIncompleteLocal');
  }
  const ahead = Number(r.ahead) || 0;
  const behind = Number(r.behind) || 0;
  const parts = [];
  if (behind > 0) parts.push(t('updCenter.behindCommits', { n: behind }));
  if (ahead > 0) parts.push(t('updCenter.aheadCommits', { n: ahead }));
  if (!parts.length) return t('updCenter.commitSynced');
  const base = parts.join(t('updCenter.commitSeparator'));
  return r.truncated ? `${base}${t('updCenter.compareTruncated', { n: Number(r.limit) || 0 })}` : base;
}
