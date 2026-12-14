/**
 * 核心层审计回归：基准不完整的不同原因必须分别归因。
 *
 * 缺陷：index.js recomputeCompare 对 local-shallow-clone / cloud-empty /
 * cloud-truncated / no-common-ancestor 四种情形都标 incompleteLocal:true，
 * formatCompareSummary 只看 incompleteLocal，导致云端截断或云端为空也被报成
 * 「本地提交快照不完整（打包时为浅克隆）」。
 */

import { describe, expect, it } from 'vitest';
import { formatCompareSummary } from '../src/core/update-check.js';

const t = (key) => {
  const map = {
    'updCenter.compareIncompleteLocal': '本地提交快照不完整（打包时为浅克隆），无法比对领先落后',
    'updCenter.cloudTruncated': '云端提交超过单次比对上限，领先落后数字不可信',
    'updCenter.noRemote': '未取到远端提交，无法确认是否有更新',
    'updCenter.revisionUnknown': '无法确认版本',
  };
  return map[key] || key;
};

const base = { ahead: 0, behind: 0, common: 0, truncated: true };

describe('formatCompareSummary 按 incompleteReason 如实归因', () => {
  it('cloud-truncated 不得说成本地浅克隆', () => {
    const text = formatCompareSummary({ ...base, incompleteLocal: true, incompleteReason: 'cloud-truncated' }, t);
    expect(text).toBe('云端提交超过单次比对上限，领先落后数字不可信');
    expect(text).not.toContain('浅克隆');
    expect(text).not.toMatch(/(领先|落后)\s*\d/);
  });

  it('cloud-empty 与 no-common-ancestor 走各自的如实文案', () => {
    expect(formatCompareSummary({ ...base, incompleteLocal: true, incompleteReason: 'cloud-empty' }, t))
      .toBe('未取到远端提交，无法确认是否有更新');
    expect(formatCompareSummary({ ...base, incompleteLocal: true, incompleteReason: 'no-common-ancestor' }, t))
      .toBe('无法确认版本');
  });

  it('local-shallow-clone 与无 reason 的旧结构保持原文案', () => {
    expect(formatCompareSummary({ ...base, incompleteLocal: true, incompleteReason: 'local-shallow-clone' }, t))
      .toBe('本地提交快照不完整（打包时为浅克隆），无法比对领先落后');
    expect(formatCompareSummary({ ...base, incompleteLocal: true }, t))
      .toBe('本地提交快照不完整（打包时为浅克隆），无法比对领先落后');
  });
});
