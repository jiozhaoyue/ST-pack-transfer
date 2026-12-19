/**
 * 更新中心纯逻辑单测。
 *
 * 移植自 Luker 的部分重点验证：
 * 1. semver 比较与 Luker 原版语义一致（含 pre-release 边界）；
 * 2. 三档 ring 归属判定（正式 / 预览 / 开发）；
 * 3. 状态判定严格跟随宿主原生 `isUpToDate`，历史丢失如实报 `revision_unknown`；
 * 4. 「当前 → 目标」对比在 dev 用 sha、其他用版本号，且**绝不产出编造的提交计数**。
 */
import { describe, expect, it } from 'vitest';
import {
  ACTIONABLE_STATUSES,
  UPDATE_RINGS,
  belongsToRing,
  buildCompareUrl,
  buildTransition,
  compareCommits,
  compareSemver,
  describeUpdateStatus,
  footerLinkMeta,
  formatCompareSummary,
  headerDescriptor,
  isPrerelease,
  normalizeRing,
  parseSemverLikeVersion,
  pickHighestTag,
  secondaryActionLabel,
  selectRing,
  evaluateRingUpdate,
  primaryActionMeta,
  sanitizeMultilineText,
  sanitizeStatusText,
  selectReleaseForRing,
  supportsNativeUpdate,
} from '../src/core/update-check.js';

describe('常量与归一 · 对齐 Luker', () => {
  it('三档 ring 与 Luker VALID_RINGS 同集合', () => {
    expect([...UPDATE_RINGS]).toEqual(['release', 'prerelease', 'dev']);
  });

  it('可动作状态集与 Luker ACTIONABLE_STATUSES 一致', () => {
    expect([...ACTIONABLE_STATUSES]).toEqual([
      'update_available', 'can_switch_target', 'revision_unknown',
    ]);
  });

  it('normalizeRing 拒绝非法值', () => {
    expect(normalizeRing('Dev')).toBe('dev');
    expect(normalizeRing('  RELEASE ')).toBe('release');
    expect(normalizeRing('beta')).toBeNull();
    expect(normalizeRing(null)).toBeNull();
    expect(normalizeRing(42)).toBeNull();
  });
});

describe('parseSemverLikeVersion · 解析', () => {
  it('接受 v 前缀、多段核心、pre-release 与 build metadata', () => {
    expect(parseSemverLikeVersion('v1.0.0')).toEqual({ core: [1, 0, 0], prerelease: null });
    expect(parseSemverLikeVersion('1.2')).toEqual({ core: [1, 2], prerelease: null });
    expect(parseSemverLikeVersion('1.0.0-beta.2')).toEqual({
      core: [1, 0, 0], prerelease: ['beta', 2],
    });
    expect(parseSemverLikeVersion('1.0.0+build.9')).toEqual({ core: [1, 0, 0], prerelease: null });
  });

  it('拒绝非版本串', () => {
    expect(parseSemverLikeVersion('release')).toBeNull();
    expect(parseSemverLikeVersion('')).toBeNull();
    expect(parseSemverLikeVersion('v1.x')).toBeNull();
  });
});

describe('compareSemver · 与 Luker 语义一致', () => {
  it('核心段按数值比较，缺位补 0', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(compareSemver('1.2.0', '1.10.0')).toBeLessThan(0);
    expect(compareSemver('2.0', '2.0.0')).toBe(0);
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0);
  });

  it('无 pre-release 的版本高于任何 pre-release（semver 11.3）', () => {
    expect(compareSemver('1.0.0', '1.0.0-beta')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
  });

  it('pre-release 内部：数字低于字母，数字按数值，前缀短者低', () => {
    expect(compareSemver('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0);
  });

  it('无法解析的一方按更低处理，不抛错', () => {
    expect(compareSemver('not-a-version', '1.0.0')).toBeLessThan(0);
    expect(compareSemver('1.0.0', 'not-a-version')).toBeGreaterThan(0);
    expect(compareSemver('abc', 'xyz')).toBe(0);
  });
});

describe('pickHighestTag · 挑最高版本', () => {
  it('跳过不可解析项，跨过 1.9 → 1.10 的字典序陷阱', () => {
    expect(pickHighestTag(['v1.0.0', 'v1.9.0', 'v1.10.0', 'nightly'])).toBe('v1.10.0');
    expect(pickHighestTag([])).toBe('');
    expect(pickHighestTag(['abc', 'def'])).toBe('');
  });
});

describe('isPrerelease · 预发布识别', () => {
  it('带标识的算预发布，正式版不算', () => {
    expect(isPrerelease('1.0.0')).toBe(false);
    expect(isPrerelease('1.0.0-beta')).toBe(true);
    expect(isPrerelease('1.0.0-rc.1')).toBe(true);
    expect(isPrerelease('1.0.0-dev')).toBe(true);
    expect(isPrerelease('garbage')).toBe(false);
  });
});

describe('三档 ring 归属', () => {
  it('release 只看正式版', () => {
    expect(belongsToRing('1.0.0', 'release')).toBe(true);
    expect(belongsToRing('1.0.0-beta', 'release')).toBe(false);
    expect(belongsToRing('1.0.0-dev', 'release')).toBe(false);
  });

  it('prerelease 接受 beta/rc，但不接受 dev 类', () => {
    expect(belongsToRing('1.0.0', 'prerelease')).toBe(true);
    expect(belongsToRing('1.0.0-beta.1', 'prerelease')).toBe(true);
    expect(belongsToRing('1.0.0-rc.2', 'prerelease')).toBe(true);
    expect(belongsToRing('1.0.0-dev', 'prerelease')).toBe(false);
    expect(belongsToRing('1.0.0-nightly', 'prerelease')).toBe(false);
  });

  it('dev 接受一切', () => {
    expect(belongsToRing('1.0.0', 'dev')).toBe(true);
    expect(belongsToRing('1.0.0-beta', 'dev')).toBe(true);
    expect(belongsToRing('1.0.0-alpha', 'dev')).toBe(true);
    expect(belongsToRing('1.0.0-dev.9', 'dev')).toBe(true);
  });

  it('不可解析的版本不属于任何 ring', () => {
    expect(belongsToRing('nightly', 'dev')).toBe(false);
    expect(belongsToRing('', 'dev')).toBe(false);
  });
});

describe('selectRing · 按通道挑最高', () => {
  const tags = ['v1.0.0', 'v1.1.0', 'v1.2.0-beta.1', 'v1.3.0-dev.2'];

  it('release 挑最高正式版', () => {
    expect(selectRing(tags, 'release')).toEqual({ tag: 'v1.1.0', version: '1.1.0' });
  });

  it('prerelease 允许 beta 参与', () => {
    expect(selectRing(tags, 'prerelease')).toEqual({ tag: 'v1.2.0-beta.1', version: '1.2.0-beta.1' });
  });

  it('dev 允许 dev 版参与', () => {
    expect(selectRing(tags, 'dev')).toEqual({ tag: 'v1.3.0-dev.2', version: '1.3.0-dev.2' });
  });

  it('没有符合的候选 ⇒ null（不编造目标）', () => {
    expect(selectRing(['v1.0.0-beta'], 'release')).toBeNull();
    expect(selectRing([], 'dev')).toBeNull();
  });
});

describe('buildTransition · 当前 → 目标', () => {
  it('正式通道比较版本号', () => {
    expect(buildTransition({
      ring: 'release',
      current: { version: '1.0.0', tag: 'v1.0.0' },
      target: { version: '1.2.0', tagName: 'v1.2.0' },
      status: 'update_available',
    })).toBe('1.0.0 → 1.2.0');
  });

  it('dev 通道比较 sha', () => {
    expect(buildTransition({
      ring: 'dev',
      current: { version: '1.0.0', revision: 'abc12345' },
      target: { revision: 'def67890' },
      status: 'update_available',
    })).toBe('abc12345 → def67890');
  });

  it('非可动作状态只显示当前值，不给箭头', () => {
    expect(buildTransition({
      ring: 'release',
      current: { version: '1.0.0', tag: 'v1.0.0' },
      target: { version: '1.0.0', tagName: 'v1.0.0' },
      status: 'up_to_date',
    })).toBe('1.0.0');
  });

  it('绝不产出「落后 N 个提交」这类计数（Luker 更新中心也不给）', () => {
    const out = buildTransition({
      ring: 'dev',
      current: { revision: 'abc12345' },
      target: { revision: 'def67890' },
      status: 'update_available',
    });
    expect(out).not.toMatch(/\d+\s*(commits?|提交|behind)/i);
    expect(out).toBe('abc12345 → def67890');
  });
});

describe('describeUpdateStatus · 跟随宿主原生判定', () => {
  it('两侧 sha 不同 ⇒ update_available 且可动作', () => {
    const r = describeUpdateStatus({
      version: { currentBranchName: 'release', currentCommitHash: 'aaaaaaaa11', remoteCommitHash: 'bbbbbbbb22', isUpToDate: false },
      localVersion: '1.0.0',
      ring: 'release',
    });
    expect(r.status).toBe('update_available');
    expect(r.actionable).toBe(true);
    expect(r.current.revision).toBe('aaaaaaaa');
    expect(r.target.revision).toBe('bbbbbbbb');
    expect(r.transition).toBe('1.0.0 → 1.0.0 (v1.0.0)'.replace(' → 1.0.0 (v1.0.0)', ''));
  });

  it('宿主说已最新 ⇒ up_to_date，不越权改写', () => {
    const r = describeUpdateStatus({
      version: { currentBranchName: 'release', currentCommitHash: 'same1234', remoteCommitHash: 'same1234', isUpToDate: true },
      localVersion: '1.0.0',
    });
    expect(r.status).toBe('up_to_date');
    expect(r.actionable).toBe(false);
    expect(r.reason).toBe('host-says-up-to-date');
  });

  it('历史丢失（sha 为空）⇒ revision_unknown，不作假', () => {
    const r = describeUpdateStatus({ version: { currentBranchName: '', currentCommitHash: '', isUpToDate: true } });
    expect(r.status).toBe('revision_unknown');
    expect(r.reason).toBe('history-lost');
    expect(r.current.revision).toBe('');
  });

  it('远端 sha 未知 ⇒ revision_unknown', () => {
    const r = describeUpdateStatus({
      version: { currentBranchName: 'release', currentCommitHash: 'abc12345', remoteCommitHash: '', isUpToDate: false },
    });
    expect(r.status).toBe('revision_unknown');
    expect(r.reason).toBe('no-remote-commit');
    expect(r.target).toBeNull();
  });

  it('完全无 version 数据 ⇒ revision_unknown（不假装最新）', () => {
    const r = describeUpdateStatus({});
    expect(r.status).toBe('revision_unknown');
    expect(r.actionable).toBe(true);
  });

  it('分支列表原样归一，标记 current', () => {
    const r = describeUpdateStatus({
      version: { currentCommitHash: 'abc12345', remoteCommitHash: 'abc12345', isUpToDate: true },
      branches: [
        { name: 'release', commit: 'abc', current: true },
        { name: 'dev', commit: 'def', label: 'Dev branch' },
        { name: '' },
      ],
    });
    expect(r.branches).toEqual([
      { name: 'release', commit: 'abc', current: true, label: 'release' },
      { name: 'dev', commit: 'def', current: false, label: 'Dev branch' },
    ]);
  });
});

describe('headerDescriptor · 状态文案与语义色', () => {
  it('每个状态都有标题 key 与 tone', () => {
    const statuses = [
      'checking', 'update_available', 'can_switch_target', 'up_to_date',
      'revision_unknown', 'error', 'running', 'completed',
    ];
    for (const s of statuses) {
      const d = headerDescriptor(s);
      expect(d.titleKey).toMatch(/^updCenter\./);
      expect(['', 'info', 'warn', 'danger']).toContain(d.tone);
    }
  });

  it('未知状态落到检查失败', () => {
    expect(headerDescriptor('nonsense').titleKey).toBe('updCenter.checkFailed');
    expect(headerDescriptor('nonsense').tone).toBe('danger');
  });
});

describe('supportsNativeUpdate · 入口可见性', () => {
  it('ST 与 Luker 支持；独立态与 TT/PT 不支持', () => {
    expect(supportsNativeUpdate('st')).toBe(true);
    expect(supportsNativeUpdate('luker')).toBe(true);
    expect(supportsNativeUpdate('standalone')).toBe(false);
    expect(supportsNativeUpdate('tt')).toBe(false);
    expect(supportsNativeUpdate('pt')).toBe(false);
    expect(supportsNativeUpdate('')).toBe(false);
  });
});

describe('secondaryActionLabel · 稍后 / 关闭（移植 Luker renderFooter）', () => {
  it('可动作状态 ⇒ 稍后', () => {
    for (const status of ACTIONABLE_STATUSES) {
      expect(secondaryActionLabel(status)).toEqual({
        labelKey: 'updCenter.later', isActionable: true,
      });
    }
  });

  it('无可执行动作 ⇒ 关闭', () => {
    expect(secondaryActionLabel('up_to_date')).toEqual({
      labelKey: 'modal.close', isActionable: false,
    });
    expect(secondaryActionLabel('completed')).toEqual({
      labelKey: 'modal.close', isActionable: false,
    });
    expect(secondaryActionLabel('')).toEqual({
      labelKey: 'modal.close', isActionable: false,
    });
  });
});

describe('footerLinkMeta · 查看提交对比（移植 Luker getFooterLinkMeta）', () => {
  it('dev 通道且有 compareUrl ⇒ 查看提交对比', () => {
    expect(footerLinkMeta({
      ring: 'dev',
      target: { compareUrl: 'https://github.com/o/r/compare/a...b', htmlUrl: 'https://github.com/o/r' },
    })).toEqual({
      url: 'https://github.com/o/r/compare/a...b',
      labelKey: 'updCenter.viewCommitDiff',
    });
  });

  it('dev 通道无 compareUrl ⇒ 查看提交', () => {
    expect(footerLinkMeta({
      ring: 'dev',
      target: { htmlUrl: 'https://github.com/o/r' },
    })).toEqual({ url: 'https://github.com/o/r', labelKey: 'updCenter.viewCommits' });
  });

  it('正式/预览通道 ⇒ 查看发布页', () => {
    expect(footerLinkMeta({
      ring: 'release',
      target: { htmlUrl: 'https://github.com/o/r/releases/tag/v1.0.0' },
    })).toEqual({
      url: 'https://github.com/o/r/releases/tag/v1.0.0',
      labelKey: 'updCenter.viewReleasePage',
    });
  });

  it('完全没有 URL ⇒ null（不渲染死链接）', () => {
    expect(footerLinkMeta({ ring: 'release' })).toBeNull();
    expect(footerLinkMeta({ ring: 'release', target: {} })).toBeNull();
  });
});

describe('buildCompareUrl · 从宿主 remoteUrl 拼装，零硬编码', () => {
  it('GitHub 风格 compare 链接', () => {
    expect(buildCompareUrl('https://github.com/o/r', 'aaaa', 'bbbb'))
      .toBe('https://github.com/o/r/compare/aaaa...bbbb');
  });

  it('剥掉 .git 后缀与末尾斜杠', () => {
    expect(buildCompareUrl('https://github.com/o/r.git/', 'aaaa', 'bbbb'))
      .toBe('https://github.com/o/r/compare/aaaa...bbbb');
  });

  it('缺参或非 http(s) ⇒ 空串', () => {
    expect(buildCompareUrl('', 'a', 'b')).toBe('');
    expect(buildCompareUrl('https://github.com/o/r', '', 'b')).toBe('');
    expect(buildCompareUrl('https://github.com/o/r', 'a', '')).toBe('');
    expect(buildCompareUrl('ftp://example.com/o/r', 'a', 'b')).toBe('');
    expect(buildCompareUrl('not-a-url', 'a', 'b')).toBe('');
  });
});

describe('describeUpdateStatus · 附带 compareUrl', () => {
  it('有 remoteUrl 时 target 带 compareUrl 与 htmlUrl', () => {
    const r = describeUpdateStatus({
      version: {
        currentBranchName: 'release',
        currentCommitHash: 'aaaaaaaa11',
        remoteCommitHash: 'bbbbbbbb22',
        remoteUrl: 'https://github.com/o/r.git',
        isUpToDate: false,
      },
      ring: 'dev',
    });
    expect(r.target.compareUrl).toBe('https://github.com/o/r/compare/aaaaaaaa11...bbbbbbbb22');
    expect(r.target.htmlUrl).toBe('https://github.com/o/r');
    expect(footerLinkMeta({ ring: 'dev', target: r.target }).labelKey).toBe('updCenter.viewCommitDiff');
  });
});

describe('compareCommits · 领先/落后分开算（对齐 GitHub compare）', () => {
  const local = [
    { sha: 'aaa1111', subject: 'local only 1' },
    { sha: 'bbb2222', subject: 'shared' },
    { sha: 'ccc3333', subject: 'shared 2' },
  ];
  const cloud = [
    { sha: 'ccc3333', subject: 'shared 2' },
    { sha: 'bbb2222', subject: 'shared' },
    { sha: 'ddd4444', subject: 'cloud only 1' },
    { sha: 'eee5555', subject: 'cloud only 2' },
  ];

  it('领先与落后各自独立计数，不互相抵消', () => {
    const r = compareCommits(local, cloud);
    expect(r.ahead).toBe(1);   /* aaa1111 本地有云端无 */
    expect(r.behind).toBe(2);  /* ddd4444, eee5555 云端有本地无 */
    expect(r.common).toBe(2);
  });

  it('领先/落后分别带出具体提交，供 UI 列出', () => {
    const r = compareCommits(local, cloud);
    expect(r.aheadCommits.map((c) => c.sha)).toEqual(['aaa1111']);
    expect(r.behindCommits.map((c) => c.sha)).toEqual(['ddd4444', 'eee5555']);
  });

  it('完全同步 ⇒ 双 0', () => {
    const r = compareCommits(local, local);
    expect(r.ahead).toBe(0);
    expect(r.behind).toBe(0);
    expect(r.common).toBe(3);
  });

  it('支持 7 位与全 sha 的前缀匹配（git 短 sha 规则）', () => {
    const r = compareCommits(
      [{ sha: 'aaa1111' }],
      [{ sha: 'aaa1111bbbb2222cccc3333' }],
    );
    expect(r.ahead).toBe(0);
    expect(r.behind).toBe(0);
    expect(r.common).toBe(1);
  });

  it('不做模糊匹配：前缀不成立就是不同提交', () => {
    const r = compareCommits([{ sha: 'aaa1111' }], [{ sha: 'bbb2222' }]);
    expect(r.ahead).toBe(1);
    expect(r.behind).toBe(1);
    expect(r.common).toBe(0);
  });

  it('空输入不抛错，双 0', () => {
    expect(compareCommits([], [])).toMatchObject({ ahead: 0, behind: 0, common: 0 });
    expect(compareCommits(null, undefined)).toMatchObject({ ahead: 0, behind: 0, common: 0 });
  });

  it('缺 sha 的脏行被忽略，不参与计数', () => {
    const r = compareCommits(
      [{ sha: '' }, { sha: 'aaa1111' }],
      [{ sha: null }, { sha: 'aaa1111' }],
    );
    expect(r.ahead).toBe(0);
    expect(r.behind).toBe(0);
    expect(r.common).toBe(1);
  });

  it('任一侧达到上限 ⇒ truncated 为真（如实标注可能截断）', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ sha: `sha${String(i).padStart(4, '0')}` }));
    expect(compareCommits(many, many).truncated).toBe(true);
    expect(compareCommits([{ sha: 'a' }], [{ sha: 'a' }]).truncated).toBe(false);
  });

  it('尊重自定义 limit', () => {
    const list = Array.from({ length: 10 }, (_, i) => ({ sha: `s${i}` }));
    expect(compareCommits(list, list, { limit: 10 }).truncated).toBe(true);
    expect(compareCommits(list, list, { limit: 50 }).truncated).toBe(false);
  });
});

describe('formatCompareSummary · 领先/落后文案', () => {
  const t = (key, params) => {
    const map = {
      'updCenter.behindCommits': `落后 ${params?.n} 个提交`,
      'updCenter.aheadCommits': `领先 ${params?.n} 个提交`,
      'updCenter.commitSynced': '与云端一致',
      'updCenter.commitSeparator': '，',
      'updCenter.compareTruncated': `（基于最近 ${params?.n} 条比对）`,
    };
    return map[key] || key;
  };

  it('落后与领先同时存在时都列出', () => {
    expect(formatCompareSummary({ ahead: 1, behind: 2 }, t))
      .toBe('落后 2 个提交，领先 1 个提交');
  });

  it('只有落后', () => {
    expect(formatCompareSummary({ ahead: 0, behind: 3 }, t)).toBe('落后 3 个提交');
  });

  it('只有领先（本地有未推的提交）', () => {
    expect(formatCompareSummary({ ahead: 2, behind: 0 }, t)).toBe('领先 2 个提交');
  });

  it('完全同步', () => {
    expect(formatCompareSummary({ ahead: 0, behind: 0 }, t)).toBe('与云端一致');
  });

  it('截断时追加口径说明，不掩盖边界', () => {
    expect(formatCompareSummary({ ahead: 0, behind: 2, truncated: true, limit: 100 }, t))
      .toBe('落后 2 个提交（基于最近 100 条比对）');
  });
});


describe('sanitizeStatusText & sanitizeMultilineText（清除检查更新错误空腔换行）', () => {
  it('折叠首尾空白与模板缩进换行为紧凑单行', () => {
    expect(sanitizeStatusText('\n   GitHub API HTTP 403\n\n   rate limit exceeded   \n')).toBe('GitHub API HTTP 403 rate limit exceeded');
    expect(sanitizeStatusText('   \n\t\n  ')).toBe('');
  });

  it('多行详情去除首尾空行并将连续空行压缩为单空行', () => {
    expect(sanitizeMultilineText('\n\nLine 1\n\n\n\nLine 2  \n\n')).toBe('Line 1\n\nLine 2');
    expect(sanitizeMultilineText('\n   \n')).toBe('');
  });
});

describe('selectReleaseForRing & evaluateRingUpdate（三档轨道真实分流）', () => {
  const sampleReleases = [
    { tagName: 'v1.0.2', prerelease: false, draft: false, publishedAt: '2026-12-15', body: 'Stable 1.0.2', commitSha: 'aaaa1111' },
    { tagName: 'v1.1.0-rc.1', prerelease: true, draft: false, publishedAt: '2026-12-18', body: 'RC 1.1.0', commitSha: 'bbbb2222' },
    { tagName: 'v1.2.0-dev.1', prerelease: true, draft: false, publishedAt: '2026-12-19', body: 'Dev build', commitSha: 'cccc3333' },
    { tagName: 'v2.0.0', prerelease: false, draft: true, publishedAt: '2026-12-19', body: 'Draft ignored' },
  ];

  it('release 轨道仅选非 draft 非 prerelease 正式版', () => {
    const picked = selectReleaseForRing(sampleReleases, 'release');
    expect(picked?.tagName).toBe('v1.0.2');
  });

  it('prerelease 轨道选出最高 RC/Beta 且排除 dev/nightly', () => {
    const picked = selectReleaseForRing(sampleReleases, 'prerelease');
    expect(picked?.tagName).toBe('v1.1.0-rc.1');
  });

  it('从 1.0.2 切到 prerelease 轨道时判定 update_available 并产出 targetRef=v1.1.0-rc.1', () => {
    const res = evaluateRingUpdate({
      ring: 'prerelease',
      localVersion: '1.0.2',
      localCommit: 'aaaa1111',
      releases: sampleReleases,
    });
    expect(res.status).toBe('update_available');
    expect(res.target?.tagName).toBe('v1.1.0-rc.1');
    expect(res.target?.targetRef).toBe('v1.1.0-rc.1');
    expect(res.transition).toBe('1.0.2 → 1.1.0-rc.1');
    expect(primaryActionMeta(res).labelKey).toBe('updCenter.updateNow');
  });

  it('当前在 1.1.0-rc.1 切回 release 轨道时判定 can_switch_target (ahead_of_ring)', () => {
    const res = evaluateRingUpdate({
      ring: 'release',
      localVersion: '1.1.0-rc.1',
      localCommit: 'bbbb2222',
      releases: sampleReleases,
    });
    expect(res.status).toBe('can_switch_target');
    expect(res.reason).toBe('ahead_of_ring');
    expect(res.target?.targetRef).toBe('v1.0.2');
    expect(primaryActionMeta(res)).toEqual({
      labelKey: 'updCenter.switchToVersion',
      params: { version: 'v1.0.2' },
      kind: 'switch',
    });
  });

  it('同版本但运行在 dev 构建时判定 can_switch_target (align_to_tag)', () => {
    const res = evaluateRingUpdate({
      ring: 'release',
      localVersion: '1.0.2',
      localCommit: 'dddd4444',
      isDevBuild: true,
      releases: sampleReleases,
    });
    expect(res.status).toBe('can_switch_target');
    expect(res.reason).toBe('align_to_tag');
    expect(res.target?.targetRef).toBe('v1.0.2');
  });

  it('dev 轨道追踪主分支提交并产出 targetRef=main', () => {
    const res = evaluateRingUpdate({
      ring: 'dev',
      localVersion: '1.0.2',
      gitVersion: {
        currentBranchName: 'main',
        currentCommitHash: 'aaaa11112222',
        remoteCommitHash: 'ffff99998888',
        isUpToDate: false,
        remoteUrl: 'https://github.com/jiozhaoyue/ST-pack-transfer',
      },
    });
    expect(res.status).toBe('update_available');
    expect(res.target?.targetRef).toBe('main');
    expect(res.transition).toBe('aaaa1111 → ffff9999');
  });

  it('dev 轨道在分离头（HEAD）且已对齐时提示切回开发分支', () => {
    const res = evaluateRingUpdate({
      ring: 'dev',
      localVersion: '1.0.2',
      gitVersion: {
        currentBranchName: 'HEAD',
        currentCommitHash: 'aaaa11112222',
        remoteCommitHash: 'aaaa11112222',
        isUpToDate: true,
        remoteUrl: 'https://github.com/jiozhaoyue/ST-pack-transfer',
      },
    });
    expect(res.status).toBe('can_switch_target');
    expect(res.reason).toBe('reattach_branch');
    expect(res.target?.targetRef).toBe('main');
    expect(primaryActionMeta(res).labelKey).toBe('updCenter.switchToDev');
  });
});
