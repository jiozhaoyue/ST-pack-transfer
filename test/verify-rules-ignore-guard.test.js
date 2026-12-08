import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  ROOT,
  evaluateCandidatesReachability,
  batchCheckGitIgnored,
} from '../tooling/rules/checks.mjs';

describe('rule-paths-resolve 与 docs-md-links 防本地假绿守卫', () => {
  it('已入库跟踪文件始终判为可达', () => {
    const trackedSet = new Set(['package.json', 'scripts/css-scope.js']);
    const verdict = evaluateCandidatesReachability(
      [path.join(ROOT, 'package.json')],
      { trackedSet, checkIgnored: () => new Set(['package.json']) },
    );
    expect(verdict.reachable).toBe(true);
    expect(verdict.reason).toBe('tracked');
  });

  it('未跟踪但未被 .gitignore 忽略的文件（待提交新文件）判为可达', () => {
    const trackedSet = new Set();
    const verdict = evaluateCandidatesReachability(
      [path.join(ROOT, 'README.md')],
      { trackedSet, checkIgnored: () => new Set() },
    );
    expect(verdict.reachable).toBe(true);
    expect(verdict.reason).toBe('unignored');
  });

  it('本地存在但未跟踪且被 .gitignore 忽略的路径判为不可达（拦截假绿）', () => {
    const trackedSet = new Set();
    const verdict = evaluateCandidatesReachability(
      [path.join(ROOT, '.gitignore')],
      { trackedSet, checkIgnored: () => new Set(['.gitignore']) },
    );
    expect(verdict.reachable).toBe(false);
    expect(verdict.reason).toBe('gitignored');
    expect(verdict.ignoredPaths).toEqual(['.gitignore']);
  });

  it('磁盘完全不存在的路径判为 missing', () => {
    const verdict = evaluateCandidatesReachability(
      [path.join(ROOT, '__nonexistent_guard_target__.md')],
      { trackedSet: new Set(), checkIgnored: () => new Set() },
    );
    expect(verdict.reachable).toBe(false);
    expect(verdict.reason).toBe('missing');
  });

  it('真实仓库下 batchCheckGitIgnored 能命中被忽略目录且放行已跟踪文件', () => {
    const ignored = batchCheckGitIgnored([
      '.private/rules-audit/claude-user-messages.md',
      'test-results/network-functions-list.md',
      'README.md',
    ]);
    expect(ignored.has('.private/rules-audit/claude-user-messages.md')).toBe(true);
    expect(ignored.has('test-results/network-functions-list.md')).toBe(true);
    expect(ignored.has('README.md')).toBe(false);
  });
});
