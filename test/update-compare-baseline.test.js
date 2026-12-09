/**
 * 更新中心「领先 / 落后」基准完整性守卫
 *
 * ## 为什么需要这条测试（用户 2026-12-09 两处实测缺陷）
 *
 * 界面曾同时出现两个虚假数字：
 * - **「落后 100 个提交」**：本地快照只有 1 条（浅克隆），云端 100 条；
 * - **「领先 303 个提交」**：本地 303 条，云端窗口只有 100 条。
 *
 * 两者根因相同：**一侧窗口更短**，取差集时把窗口外条目误算成单向差异。
 * 本测试把「基准不完整必须如实降级、不得报假数字」钉成契约。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CLOUD_COMPARE_LIMIT,
  compareCommits,
  formatCompareSummary,
} from '../src/core/update-check.js';
import { CLOUD_MAX_PAGES, CLOUD_PAGE_SIZE } from '../src/core/changelog.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('云端提交拉取必须分页覆盖全量', () => {
  it('单页上限与翻页上限使可比窗口至少与比对上限同量级', () => {
    const capacity = CLOUD_PAGE_SIZE * CLOUD_MAX_PAGES;
    expect(capacity).toBeGreaterThanOrEqual(CLOUD_COMPARE_LIMIT);
  });

  it('fetchCloudCommits 源码必须带 page 参数翻页（禁止单页写死）', () => {
    const src = readFileSync(join(ROOT, 'src/core/changelog.js'), 'utf8');
    expect(src).toMatch(/page=\$\{page\}/);
    expect(src).toMatch(/CLOUD_MAX_PAGES/);
    /* 旧实现把 per_page=100 与 URL 拼死在一行，不允许回归。 */
    expect(src).not.toMatch(/commits\?per_page=100'/);
  });
});

describe('基准不完整判定（UI 层 recomputeCompare）', () => {
  const indexSrc = readFileSync(join(ROOT, 'index.js'), 'utf8');

  it('本地只有 1 条（浅克隆）必须判定不完整，不得报落后', () => {
    expect(indexSrc).toMatch(/localCommits\.length <= 1/);
    expect(indexSrc).toMatch(/local-shallow-clone/);
  });

  it('云端为空必须判定不完整，不得把本地全算成领先', () => {
    expect(indexSrc).toMatch(/cloudCommits\.length === 0/);
    expect(indexSrc).toMatch(/cloud-empty/);
  });

  it('云端触达翻页上限必须判定不完整', () => {
    expect(indexSrc).toMatch(/cloudCommits\.truncated === true/);
    expect(indexSrc).toMatch(/cloud-truncated/);
  });

  it('两侧毫无交集必须判定不完整（历史被重写等），不得报成领先落后', () => {
    expect(indexSrc).toMatch(/probe\.common === 0/);
    expect(indexSrc).toMatch(/no-common-ancestor/);
  });

  it('比对上限取自单一真源常量，不写死数字', () => {
    expect(indexSrc).toMatch(/CLOUD_COMPARE_LIMIT/);
    expect(indexSrc).not.toMatch(/compareCommits\(localCommits, cloudCommits, \{ limit: 100 \}\)/);
  });
});

describe('不完整状态下文案必须如实说明', () => {
  const t = (key) => {
    const map = {
      'updCenter.compareIncompleteLocal': '本地提交快照不完整（打包时为浅克隆），无法比对领先落后',
      'updCenter.behindCommits': '落后 N',
      'updCenter.aheadCommits': '领先 N',
      'updCenter.commitSynced': '与云端一致',
      'updCenter.commitSeparator': '，',
      'updCenter.compareTruncated': '（基于最近 N 条比对）',
    };
    return map[key] || key;
  };

  it('incompleteLocal 时不输出任何数字', () => {
    const text = formatCompareSummary({ incompleteLocal: true, ahead: 0, behind: 0 }, t);
    expect(text).toBe('本地提交快照不完整（打包时为浅克隆），无法比对领先落后');
    /* 关键：不得出现「领先 N / 落后 N」这类计数（文案里的「领先落后」是说明词，不算数字）。 */
    expect(text).not.toMatch(/领先\s*\d/);
    expect(text).not.toMatch(/落后\s*\d/);
  });
});

describe('正常基准下仍按 GitHub compare 语义计算', () => {
  it('本地 3 条 / 云端 4 条：前进 1、落后 2', () => {
    const local = [{ sha: 'aaa1111' }, { sha: 'bbb2222' }, { sha: 'ccc3333' }];
    const cloud = [
      { sha: 'ccc3333' }, { sha: 'bbb2222' },
      { sha: 'ddd4444' }, { sha: 'eee5555' },
    ];
    const r = compareCommits(local, cloud);
    expect(r.ahead).toBe(1);
    expect(r.behind).toBe(2);
    expect(r.common).toBe(2);
  });
});
