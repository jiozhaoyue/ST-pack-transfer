/**
 * 更新后「更新公告（What's New）」纯逻辑引擎（无 DOM）。
 *
 * 机制完整对标 Luker `src/whats-new.js`（AGPL-3.0-or-later）：
 * - 解析双语结构化 Markdown 更新日志（`## 未发布 / Unreleased` 与 `## vX.Y.Z (YYYY-MM-DD)`）；
 * - 区分正式/预览版升级（`kind: 'release'`，按语义版本区间聚合全部更新节）与开发版提交变化（`kind: 'dev'`，展示 `未发布` 节与区间提交摘要）；
 * - 记录 `{ version, revision }` 已读身份，并向后兼容迁移旧 `st-pack-transfer:seen-changelog-version` 键；
 * - 降级或首次补齐 `revision` 时返回 `silentSync` 静默同步，不打扰用户；
 * - 仅在用户主动确认关闭弹窗后才写入已读（由调用方在 `onAck` 中调用 `markSeenIdentity`）。
 */

import { CHANGELOG_SEEN_KEY, changelogReleases } from './changelog.js';
import {
  GENERATED_WHATS_NEW_EN,
  GENERATED_WHATS_NEW_ZH,
} from './whats-new.generated.js';

export const WHATS_NEW_SEEN_KEY = 'st-pack-transfer:whats-new-seen';
export const DEFAULT_REPO_SLUG = 'jiozhaoyue/ST-pack-transfer';
export const DEFAULT_DOCS_CHANGELOG_ZH = 'https://github.com/jiozhaoyue/ST-pack-transfer/blob/main/docs/CHANGELOG.md';
export const DEFAULT_DOCS_CHANGELOG_EN = 'https://github.com/jiozhaoyue/ST-pack-transfer/blob/main/docs/CHANGELOG.en.md';

const HEX_REVISION_RE = /^[0-9a-f]{6,40}$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;
const UNRELEASED_HEADING_RE = /^##\s+(?:Unreleased|未发布|未發布)\s*$/i;
const RELEASE_HEADING_RE = /^##\s+v?([^\s(]+)(?:\s*\(([^)]+)\))?\s*$/i;
const COMPARE_FOOTER_LINE_RE = /^\*\*(?:Full Changelog|完整更新日志|完整更新日誌)\*\*[：:].*$/i;

/**
 * 解析语义化版本（含可选预发布段）。
 * @param {string | null | undefined} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[] } | null}
 */
export function parseSemverLikeVersion(raw) {
  const m = String(raw || '').trim().match(SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

/**
 * 语义化版本大小比较：a > b 返回 1，a < b 返回 -1，相等或不可比较返回 0。
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
  const pa = parseSemverLikeVersion(a);
  const pb = parseSemverLikeVersion(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const sa = aPre[i];
    const sb = bPre[i];
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return sa > sb ? 1 : -1;
  }
  return 0;
}

/**
 * 去除单个版本节末尾的 compare 页脚行与首尾空行。
 * @param {string[]} bodyLines
 * @returns {string}
 */
function normalizeSectionBody(bodyLines) {
  return bodyLines
    .filter((line) => !COMPARE_FOOTER_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
}

/**
 * 解析结构化 Markdown 更新日志，输出可选 `unreleased` 与按文件顺序排列的 `releases`（最新在前）。
 * @param {string} content
 * @returns {{ unreleased: { version: null, date: null, unreleased: true, markdown: string } | null, releases: Array<{ version: string, date: string | null, unreleased: false, markdown: string }> }}
 */
export function parseChangelogMarkdown(content) {
  const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n');
  let unreleased = null;
  const releases = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const markdown = normalizeSectionBody(current.lines);
    if (markdown.length > 0) {
      const section = {
        version: current.version,
        date: current.date,
        unreleased: current.unreleased,
        markdown,
      };
      if (section.unreleased) {
        if (!unreleased) unreleased = section;
      } else {
        releases.push(section);
      }
    }
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      flush();
      if (UNRELEASED_HEADING_RE.test(line)) {
        current = { version: null, date: null, unreleased: true, lines: [] };
        continue;
      }
      const match = line.match(RELEASE_HEADING_RE);
      if (match && parseSemverLikeVersion(match[1])) {
        current = {
          version: match[1].trim().replace(/^v/i, ''),
          date: match[2] ? match[2].trim() : null,
          unreleased: false,
          lines: [],
        };
      }
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();

  return { unreleased, releases };
}

/**
 * 当两端修订均为合法 hex commit hash 时构造 GitHub compare URL。
 * @param {string | null | undefined} previousRevision
 * @param {string | null | undefined} currentRevision
 * @param {string} [repoSlug]
 * @returns {string | null}
 */
export function buildCompareUrl(previousRevision, currentRevision, repoSlug = DEFAULT_REPO_SLUG) {
  const prev = String(previousRevision || '').trim();
  const cur = String(currentRevision || '').trim();
  if (!prev || !cur || prev === cur) return null;
  if (!HEX_REVISION_RE.test(prev) || !HEX_REVISION_RE.test(cur)) return null;
  const slug = String(repoSlug || DEFAULT_REPO_SLUG).trim().replace(/^\/+|\/+$/g, '');
  return `https://github.com/${slug}/compare/${encodeURIComponent(prev)}...${encodeURIComponent(cur)}`;
}

/**
 * 归一化短 SHA（取前 7 位小写，非法返回 null）。
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
function normalizeRevision(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || !HEX_REVISION_RE.test(trimmed)) return null;
  return trimmed.slice(0, 7).toLowerCase();
}

/**
 * 在完整提交列表（最早→最新）中提取 `(previousRevision, currentRevision]` 区间的新提交（最新在前）。
 * 跳过纯 CI 报告提交（`chore(ci): run report`）以免噪音淹没用户可见变更。
 * @param {Array<{ sha?: string, date?: string, subject?: string }>} commits
 * @param {string | null | undefined} previousRevision
 * @param {string | null | undefined} currentRevision
 * @param {number} [limit]
 * @returns {Array<{ sha: string, date: string, subject: string }>}
 */
export function collectCommitsBetween(commits, previousRevision, currentRevision, limit = 15) {
  if (!Array.isArray(commits) || commits.length === 0) return [];
  const prev = normalizeRevision(previousRevision);
  const cur = normalizeRevision(currentRevision);
  if (!cur) return [];

  const curIdx = commits.findIndex((c) => normalizeRevision(c?.sha) === cur);
  const endIdx = curIdx >= 0 ? curIdx : commits.length - 1;
  let startIdx = Math.max(0, endIdx - limit + 1);

  if (prev) {
    const prevIdx = commits.findIndex((c) => normalizeRevision(c?.sha) === prev);
    if (prevIdx >= 0 && prevIdx < endIdx) {
      startIdx = prevIdx + 1;
    } else if (prevIdx >= endIdx) {
      return [];
    }
  }

  return commits
    .slice(startIdx, endIdx + 1)
    .filter((c) => {
      const subj = String(c?.subject || '').trim();
      if (!subj) return false;
      if (/^chore\(ci\):\s*run report/i.test(subj)) return false;
      return true;
    })
    .reverse()
    .slice(0, limit)
    .map((c) => ({
      sha: normalizeRevision(c.sha) || String(c.sha || '').slice(0, 7),
      date: String(c.date || ''),
      subject: String(c.subject || '').trim(),
    }));
}

/**
 * 把开发提交列表转为结构化 Markdown 列表，用于 dev 弹窗中 `Unreleased` 为空或作为补充区间提交展示。
 * @param {Array<{ sha: string, date: string, subject: string }>} rows
 * @param {string} [heading]
 * @returns {string}
 */
export function formatCommitsAsMarkdown(rows, heading = '') {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const lines = [];
  if (heading) lines.push(`### ${heading}`, '');
  for (const row of rows) {
    const prefix = row.sha ? `\`${row.sha}\` ` : '';
    lines.push(`- ${prefix}${row.subject}`);
  }
  return lines.join('\n');
}

/**
 * 按语言解析内置打包的双语更新日志 Markdown 与外链地址。
 * @param {string} [locale]
 * @returns {{ unreleased: object | null, releases: Array<object>, changelogUrl: string, localeKey: 'zh-CN' | 'en-US' }}
 */
export function resolveBundledChangelog(locale = 'zh-CN') {
  const isZh = String(locale || '').toLowerCase().startsWith('zh');
  const localeKey = isZh ? 'zh-CN' : 'en-US';
  const changelogUrl = isZh ? DEFAULT_DOCS_CHANGELOG_ZH : DEFAULT_DOCS_CHANGELOG_EN;

  let raw = '';
  try {
    if (typeof __APP_WHATS_NEW__ !== 'undefined' && __APP_WHATS_NEW__) {
      raw = isZh ? String(__APP_WHATS_NEW__.zh || '') : String(__APP_WHATS_NEW__.en || '');
    }
  } catch { /* 未注入 */ }

  if (!raw) {
    raw = isZh ? String(GENERATED_WHATS_NEW_ZH || '') : String(GENERATED_WHATS_NEW_EN || '');
  }

  if (raw.trim()) {
    return { ...parseChangelogMarkdown(raw), changelogUrl, localeKey };
  }

  /* 极端兜底：从 changelog.js 的 FALLBACK_RELEASES 合成标准节。 */
  const releases = changelogReleases().map((rel) => ({
    version: rel.version,
    date: rel.date || null,
    unreleased: false,
    markdown: rel.notes.map((n) => `- ${n}`).join('\n'),
  }));
  return { unreleased: null, releases, changelogUrl, localeKey };
}

/**
 * 读取已确认的版本与提交身份（自动向后兼容旧 `CHANGELOG_SEEN_KEY`）。
 * @param {Storage | { getItem?: Function } | null} [storage]
 * @returns {{ lastSeenVersion: string | null, lastSeenRevision: string | null }}
 */
export function readSeenIdentity(storage = null) {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store?.getItem) return { lastSeenVersion: null, lastSeenRevision: null };
    const rawJson = store.getItem(WHATS_NEW_SEEN_KEY);
    if (rawJson) {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        const v = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
        const r = typeof parsed.revision === 'string' && parsed.revision.trim() ? parsed.revision.trim() : null;
        return { lastSeenVersion: v, lastSeenRevision: r };
      }
    }
    /* 向后兼容：迁移旧单值 key（可能是语义版本，也可能是开发版短 SHA）。 */
    const legacy = String(store.getItem(CHANGELOG_SEEN_KEY) || '').trim();
    if (legacy) {
      if (parseSemverLikeVersion(legacy)) {
        return { lastSeenVersion: legacy.replace(/^v/i, ''), lastSeenRevision: null };
      }
      const rev = normalizeRevision(legacy);
      if (rev) {
        return { lastSeenVersion: null, lastSeenRevision: rev };
      }
      return { lastSeenVersion: legacy, lastSeenRevision: null };
    }
    return { lastSeenVersion: null, lastSeenRevision: null };
  } catch {
    return { lastSeenVersion: null, lastSeenRevision: null };
  }
}

/**
 * 写入已确认的版本与提交身份（同时同步旧 `CHANGELOG_SEEN_KEY` 保持兼容）。
 * @param {{ version?: string | null, revision?: string | null }} identity
 * @param {Storage | { setItem?: Function } | null} [storage]
 * @returns {boolean}
 */
export function markSeenIdentity({ version = null, revision = null } = {}, storage = null) {
  try {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store?.setItem) return false;
    const cleanVersion = typeof version === 'string' && version.trim() ? version.trim().replace(/^v/i, '') : null;
    const cleanRevision = normalizeRevision(revision) || (typeof revision === 'string' && revision.trim() ? revision.trim() : null);
    store.setItem(WHATS_NEW_SEEN_KEY, JSON.stringify({
      version: cleanVersion,
      revision: cleanRevision,
    }));
    const legacyVal = cleanVersion || cleanRevision || '';
    if (legacyVal) store.setItem(CHANGELOG_SEEN_KEY, legacyVal);
    return true;
  } catch {
    return false;
  }
}

/**
 * 核心判定函数（完整对标 Luker `evaluateWhatsNew`）：
 * 决定本次启动是否弹出更新公告、展示哪些版本节、以及是否需要静默回填已读状态。
 *
 * @param {{
 *   seen?: { lastSeenVersion?: string | null, lastSeenRevision?: string | null } | null,
 *   current?: { version?: string, revision?: string | null, kind?: 'release' | 'prerelease' | 'dev', baseVersion?: string | null } | null,
 *   changelog?: { unreleased: object | null, releases: Array<object>, changelogUrl?: string } | null,
 *   commits?: Array<{ sha?: string, date?: string, subject?: string }>,
 *   enabled?: boolean,
 *   repoSlug?: string,
 *   changelogUrl?: string,
 *   commitsHeading?: string,
 * }} params
 * @returns {{ payload: Record<string, any>, silentSync: { version: string | null, revision: string | null } | null }}
 */
export function evaluateWhatsNew({
  seen = null,
  current = null,
  changelog = null,
  commits = [],
  enabled = true,
  repoSlug = DEFAULT_REPO_SLUG,
  changelogUrl = '',
  commitsHeading = '',
} = {}) {
  if (!enabled || !current) {
    return { payload: { show: false }, silentSync: null };
  }

  const rawVersion = String(current.version || '').trim().replace(/^v/i, '');
  const currentRevision = normalizeRevision(current.revision) || (current.kind === 'dev' ? normalizeRevision(rawVersion) : null);
  const isSemverCurrent = Boolean(parseSemverLikeVersion(rawVersion));
  const isDevBuild = current.kind === 'dev' || !isSemverCurrent;
  const displayVersion = isSemverCurrent
    ? rawVersion
    : (parseSemverLikeVersion(current.baseVersion) ? String(current.baseVersion).trim().replace(/^v/i, '') : null);

  if (!rawVersion && !currentRevision) {
    return { payload: { show: false }, silentSync: null };
  }

  const lastSeenVersion = seen?.lastSeenVersion && parseSemverLikeVersion(seen.lastSeenVersion)
    ? String(seen.lastSeenVersion).trim().replace(/^v/i, '')
    : null;
  const lastSeenRevision = normalizeRevision(seen?.lastSeenRevision)
    || (!lastSeenVersion && seen?.lastSeenVersion ? normalizeRevision(seen.lastSeenVersion) : null);

  const parsedChangelog = changelog || { unreleased: null, releases: [] };
  const resolvedChangelogUrl = changelogUrl || parsedChangelog.changelogUrl || DEFAULT_DOCS_CHANGELOG_ZH;
  const { unreleased, releases = [] } = parsedChangelog;

  /* ── 分支 A：开发版构建（无正式/预览 tag，按 commit SHA 追踪） ── */
  if (isDevBuild) {
    if (!currentRevision) {
      return { payload: { show: false }, silentSync: null };
    }
    if (lastSeenRevision && lastSeenRevision === currentRevision) {
      return { payload: { show: false }, silentSync: null };
    }
    const diffCommits = collectCommitsBetween(commits, lastSeenRevision, currentRevision, 12);
    const sections = [];
    if (unreleased) sections.push(unreleased);
    if (diffCommits.length > 0) {
      const md = formatCommitsAsMarkdown(diffCommits, commitsHeading);
      if (md) {
        sections.push({
          version: null,
          date: diffCommits[0]?.date || null,
          unreleased: false,
          commitDigest: true,
          markdown: md,
        });
      }
    }
    return {
      payload: {
        show: true,
        kind: 'dev',
        currentVersion: displayVersion || currentRevision,
        previousVersion: lastSeenVersion,
        currentRevision,
        previousRevision: lastSeenRevision,
        sections,
        changelogUrl: resolvedChangelogUrl,
        compareUrl: buildCompareUrl(lastSeenRevision, currentRevision, repoSlug),
      },
      silentSync: null,
    };
  }

  /* ── 分支 B：正式版 / 预览版（有合法 semver） ── */

  // B1: 首次启用该功能的老用户（无 lastSeenVersion）→ 展示当前版本节一次
  if (!lastSeenVersion) {
    const sections = [];
    if (unreleased) sections.push(unreleased);
    const exact = releases.find((s) => s.version && compareSemver(s.version, rawVersion) === 0);
    if (exact) sections.push(exact);
    return {
      payload: {
        show: true,
        kind: 'release',
        currentVersion: rawVersion,
        previousVersion: null,
        currentRevision,
        previousRevision: lastSeenRevision,
        sections,
        changelogUrl: resolvedChangelogUrl,
        compareUrl: buildCompareUrl(lastSeenRevision, currentRevision, repoSlug),
      },
      silentSync: null,
    };
  }

  const versionCmp = compareSemver(rawVersion, lastSeenVersion);

  // B2: 版本升级（聚合 (lastSeenVersion, currentVersion] 之间全部版本节）
  if (versionCmp > 0) {
    const sections = [];
    if (unreleased) sections.push(unreleased);
    for (const section of releases) {
      if (
        section.version
        && compareSemver(section.version, lastSeenVersion) > 0
        && compareSemver(section.version, rawVersion) <= 0
      ) {
        sections.push(section);
      }
    }
    return {
      payload: {
        show: true,
        kind: 'release',
        currentVersion: rawVersion,
        previousVersion: lastSeenVersion,
        currentRevision,
        previousRevision: lastSeenRevision,
        sections,
        changelogUrl: resolvedChangelogUrl,
        compareUrl: buildCompareUrl(lastSeenRevision, currentRevision, repoSlug),
      },
      silentSync: null,
    };
  }

  // B3: 降级 → 静默同步不弹窗
  if (versionCmp < 0) {
    return {
      payload: { show: false },
      silentSync: { version: rawVersion, revision: currentRevision },
    };
  }

  // B4: 同 semver 但 commit 变了 → 按 dev 更新弹出
  if (currentRevision && lastSeenRevision && currentRevision !== lastSeenRevision) {
    const diffCommits = collectCommitsBetween(commits, lastSeenRevision, currentRevision, 12);
    const sections = [];
    if (unreleased) sections.push(unreleased);
    if (diffCommits.length > 0) {
      const md = formatCommitsAsMarkdown(diffCommits, commitsHeading);
      if (md) {
        sections.push({
          version: null,
          date: diffCommits[0]?.date || null,
          unreleased: false,
          commitDigest: true,
          markdown: md,
        });
      }
    }
    return {
      payload: {
        show: true,
        kind: 'dev',
        currentVersion: rawVersion,
        previousVersion: lastSeenVersion,
        currentRevision,
        previousRevision: lastSeenRevision,
        sections,
        changelogUrl: resolvedChangelogUrl,
        compareUrl: buildCompareUrl(lastSeenRevision, currentRevision, repoSlug),
      },
      silentSync: null,
    };
  }

  // B5: 同版本且原先未记录 revision → 静默回填
  if (currentRevision && !lastSeenRevision) {
    return {
      payload: { show: false },
      silentSync: { version: rawVersion, revision: currentRevision },
    };
  }

  return { payload: { show: false }, silentSync: null };
}
