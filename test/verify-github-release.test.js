import { describe, it, expect } from 'vitest';
import {
  parseGithubRepoFromRemote,
  isPrereleaseTag,
  evaluateWorkflowRuns,
  evaluateReleasePayload,
  evaluateDeploymentsPayload,
  evaluateHttpProbe,
  parseCliArgs,
} from '../tooling/verify-github-release.mjs';

describe('GitHub 发版实证校验器纯判定逻辑', () => {
  it('parseGithubRepoFromRemote 支持 HTTPS 与 SSH remote', () => {
    expect(parseGithubRepoFromRemote('https://github.com/jiozhaoyue/ST-pack-transfer.git')).toBe('jiozhaoyue/ST-pack-transfer');
    expect(parseGithubRepoFromRemote('git@github.com:jiozhaoyue/ST-pack-transfer.git')).toBe('jiozhaoyue/ST-pack-transfer');
    expect(parseGithubRepoFromRemote('https://github.com/jiozhaoyue/ST-pack-transfer')).toBe('jiozhaoyue/ST-pack-transfer');
    expect(parseGithubRepoFromRemote('')).toBe('');
  });

  it('isPrereleaseTag 与 release.yml 预发布语义一致', () => {
    expect(isPrereleaseTag('v1.0.0')).toBe(false);
    expect(isPrereleaseTag('v1.0.0-beta.1')).toBe(true);
    expect(isPrereleaseTag('v1.0.0-rc.2')).toBe(true);
  });

  it('evaluateWorkflowRuns 精确区分 pending / fail / pass，并优先匹配目标 branch/tag', () => {
    expect(evaluateWorkflowRuns({ workflow: 'checks.yml', sha: 'abc', runs: [] }).state).toBe('pending');
    expect(evaluateWorkflowRuns({
      workflow: 'checks.yml',
      sha: 'abc',
      runs: [{ headSha: 'abc', status: 'in_progress', conclusion: '', databaseId: 1 }],
    }).state).toBe('pending');
    expect(evaluateWorkflowRuns({
      workflow: 'checks.yml',
      sha: 'abc',
      runs: [{ headSha: 'abc', status: 'completed', conclusion: 'failure', databaseId: 2 }],
    }).state).toBe('fail');
    const pass = evaluateWorkflowRuns({
      workflow: 'checks.yml',
      sha: 'abc',
      branch: 'v1.0.0',
      runs: [
        { headSha: 'abc', headBranch: 'main', status: 'completed', conclusion: 'success', databaseId: 3, url: 'https://example.test/3' },
        { headSha: 'abc', headBranch: 'v1.0.0', status: 'in_progress', conclusion: '', databaseId: 4, url: 'https://example.test/4' },
      ],
    });
    expect(pass.state).toBe('pending');
    expect(pass.runId).toBe(4);
  });

  it('evaluateReleasePayload 拦截草稿、预发布错配、缺资产或空资产', () => {
    const okRes = evaluateReleasePayload({
      tag: 'v1.0.0',
      release: {
        isDraft: false,
        isPrerelease: false,
        url: 'https://github.com/a/b/releases/tag/v1.0.0',
        assets: [{ name: 'ST-pack-transfer-offline.html', size: 2048000, url: 'https://github.com/a/b/releases/download/v1.0.0/ST-pack-transfer-offline.html' }],
      },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.asset.size).toBe(2048000);

    const badDraft = evaluateReleasePayload({
      tag: 'v1.0.0',
      release: { isDraft: true, isPrerelease: true, assets: [{ name: 'ST-pack-transfer-offline.html', size: 10 }] },
    });
    expect(badDraft.ok).toBe(false);
    expect(badDraft.errors.length).toBe(3);

    const missing = evaluateReleasePayload({ tag: 'v1.0.0', release: null });
    expect(missing.ok).toBe(false);
  });

  it('evaluateDeploymentsPayload 强制 github-pages 与 github-pages-docs 各自恰有 1 条活跃 success', () => {
    const ok = evaluateDeploymentsPayload({
      appDeps: [{ id: 1, latestState: 'success', environmentUrl: 'https://jiozhaoyue.github.io/ST-pack-transfer/' }],
      docsDeps: [{ id: 2, latestState: 'success', environmentUrl: 'https://jiozhaoyue.github.io/ST-pack-transfer/docs/' }],
    });
    expect(ok.ok).toBe(true);

    const bad = evaluateDeploymentsPayload({
      appDeps: [
        { id: 1, latestState: 'success', environmentUrl: 'https://example.test/' },
        { id: 2, latestState: 'inactive', environmentUrl: 'https://example.test/' },
      ],
      docsDeps: [{ id: 3, latestState: 'failure', environmentUrl: 'http://insecure.test/' }],
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBe(3);
  });

  it('evaluateHttpProbe 与 parseCliArgs 正常判定', () => {
    const okHtml = evaluateHttpProbe({
      name: 'Pages 应用',
      url: 'https://example.test/',
      code: 200,
      bytes: 1200,
      bodySample: '<div id="app"></div>',
      expectPattern: /id=["']app["']/,
    });
    expect(okHtml.ok).toBe(true);

    const badHtml = evaluateHttpProbe({
      name: 'Pages 应用',
      url: 'https://example.test/',
      code: 404,
      bytes: 0,
      bodySample: 'Not Found',
      expectPattern: /id=["']app["']/,
    });
    expect(badHtml.ok).toBe(false);

    const cli = parseCliArgs(['--tag', 'v1.0.0', '--wait', '--timeout-sec=600', '--log-dir', '/tmp/ci-logs', '--json']);
    expect(cli.tag).toBe('v1.0.0');
    expect(cli.wait).toBe(true);
    expect(cli.timeoutSec).toBe(600);
    expect(cli.logDir).toBe('/tmp/ci-logs');
    expect(cli.json).toBe(true);
  });
});
