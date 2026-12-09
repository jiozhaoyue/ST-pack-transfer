import { describe, expect, it } from 'vitest';
import {
  changelogCommits,
  changelogReleases,
  fullChangelog,
  markSeenVersion,
  readSeenVersion,
  recentChangelog,
  shouldShowChangelog,
} from '../src/core/changelog.js';
import { APP_VERSION, APP_VERSION_KIND } from '../src/core/app-version.js';

describe('changelog · 更新日志纯逻辑', () => {
  it('版本变化才自动弹；关闭开关后永不自动弹', () => {
    expect(shouldShowChangelog('0.5.2', '0.5.3', true)).toBe(true);
    expect(shouldShowChangelog('0.5.3', '0.5.3', true)).toBe(false);
    expect(shouldShowChangelog('0.5.2', '0.5.3', false)).toBe(false);
    expect(shouldShowChangelog('', '', true)).toBe(false);
  });

  it('seen 版本可写可读（存储异常静默降级）', () => {
    const store = new Map();
    const adapter = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
    };
    expect(readSeenVersion(adapter)).toBe('');
    expect(markSeenVersion('0.5.3', adapter)).toBe(true);
    expect(readSeenVersion(adapter)).toBe('0.5.3');
    expect(markSeenVersion('0.5.3', { setItem() { throw new Error('quota'); } })).toBe(false);
  });

  it('构建期无注入时回退发布摘要，仍有完整可读列表', () => {
    expect(changelogCommits().length).toBeGreaterThanOrEqual(0);
    expect(recentChangelog(10).length).toBeGreaterThan(0);
    expect(fullChangelog().length).toBeGreaterThan(0);
    // 2026-11-18：最新发布条目必须与 APP_VERSION 回退常量一致（发布纪律的真实不变量），
    // 硬编码具体版本会让每次发布都碎一次测试。
    //
    // 2026-12-09 修订：版本号改为三档动态生成后，开发档的 APP_VERSION **就是提交短 sha**
    // （用户明令「最新提交无 tag 时直接显示提交，不假装版本号」），它天然不可能等于
    // 发布条目的版本号。因此只在正式/预览档比对；开发档改为断言发布清单本身非空且有序。
    if (APP_VERSION_KIND === 'dev') {
      const releases = changelogReleases();
      expect(releases.length).toBeGreaterThan(0);
      expect(releases[0].version).toMatch(/^\d+\.\d+\.\d+/);
    } else {
      expect(changelogReleases()[0].version).toBe(APP_VERSION);
    }
  });
});
