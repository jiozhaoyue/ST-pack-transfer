#!/usr/bin/env node
/**
 * GitHub 发版远端实证校验器（铁律 115 / D-19 / R-04）
 *
 * 强制校验远端 GitHub 实际发布状态，取得一手实证后才允许交接或宣布发版完成：
 *   1. 本地 tag 与 origin 远端 tag 指向同一个 commit SHA；
 *   2. checks.yml / release.yml / deploy.yml 在该 commit 上均已 completed 且 conclusion === 'success'；
 *   3. 目标 GitHub Release 存在、非草稿、prerelease 标志与 tag 语义一致、离线 HTML 资产存在且大小有效；
 *   4. github-pages 与 github-pages-docs 各自恰有 1 条活跃 success deployment；
 *   5. 线上应用根页、文档站 /docs/ 与离线 HTML 下载链均 HTTP 可达（支持系统代理与 15 秒单次超时）。
 *
 * 用法：
 *   node tooling/verify-github-release.mjs [--tag v1.0.0] [--wait] [--timeout-sec 900] [--poll-sec 20] [--out path] [--json]
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ASSET_NAME = 'ST-pack-transfer-offline.html';
export const DEFAULT_LOG_DIR = path.join(ROOT, 'test-results', 'ci-logs');
export const MIN_ASSET_BYTES = 1024;
const HTTP_TIMEOUT_SEC = 15;

export function parseGithubRepoFromRemote(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') return '';
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = /^(?:ssh:\/\/)?git@[^:/]+[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch) return sshMatch[1];
  return '';
}

export function isPrereleaseTag(tag) {
  const core = String(tag || '').replace(/^v/, '');
  return /^[0-9]+(\.[0-9]+)*(-[0-9A-Za-z.-]+)?$/.test(core) && core.includes('-');
}

export function evaluateWorkflowRuns({ workflow, sha, branch = '', runs }) {
  const list = Array.isArray(runs) ? runs : [];
  const bySha = list.filter((r) => !sha || r.headSha === sha);
  const matching = branch
    ? (bySha.filter((r) => r.headBranch === branch).length ? bySha.filter((r) => r.headBranch === branch) : bySha)
    : bySha;
  if (!matching.length) {
    return { workflow, state: 'pending', status: 'missing', conclusion: 'no-run', runId: null, url: '' };
  }
  const latest = matching[0];
  const status = latest.status || 'unknown';
  const conclusion = latest.conclusion || '';
  const base = {
    workflow,
    status,
    conclusion: conclusion || status,
    runId: latest.databaseId ?? latest.id ?? null,
    url: latest.url || latest.html_url || '',
    headBranch: latest.headBranch || '',
  };
  if (status !== 'completed') return { ...base, state: 'pending' };
  if (conclusion === 'success') return { ...base, state: 'pass' };
  return { ...base, state: 'fail' };
}

export function evaluateReleasePayload({
  tag,
  release,
  expectedAssetName = DEFAULT_ASSET_NAME,
  minAssetBytes = MIN_ASSET_BYTES,
}) {
  const errors = [];
  if (!release || typeof release !== 'object') {
    return { ok: false, errors: [`Release ${tag} 不存在`], asset: null };
  }
  if (release.isDraft) errors.push(`Release ${tag} 仍处于 Draft 状态`);
  const wantPre = isPrereleaseTag(tag);
  if (Boolean(release.isPrerelease) !== wantPre) {
    errors.push(`Release ${tag} isPrerelease=${Boolean(release.isPrerelease)} 与标签预期 ${wantPre} 不一致`);
  }
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((a) => a && a.name === expectedAssetName) || null;
  if (!asset) {
    errors.push(`Release ${tag} 缺少资产 ${expectedAssetName}`);
  } else if (Number(asset.size || 0) < minAssetBytes) {
    errors.push(`Release ${tag} 资产 ${expectedAssetName} 体积过小（${asset.size} < ${minAssetBytes}）`);
  }
  return {
    ok: errors.length === 0,
    errors,
    url: release.url || '',
    isPrerelease: Boolean(release.isPrerelease),
    asset: asset ? { name: asset.name, size: Number(asset.size || 0), url: asset.url || '' } : null,
  };
}

export function evaluateDeploymentsPayload({ appDeps, docsDeps }) {
  const errors = [];
  const inspectEnv = (envName, list) => {
    const arr = Array.isArray(list) ? list : [];
    if (arr.length !== 1) {
      errors.push(`${envName} deployment 数量必须恰好为 1（实际 ${arr.length}）`);
      return null;
    }
    const dep = arr[0];
    if (dep.latestState !== 'success') {
      errors.push(`${envName} deployment #${dep.id} 最新状态为 ${dep.latestState || 'unknown'}（要求 success）`);
    }
    if (!dep.environmentUrl || !/^https:\/\//i.test(dep.environmentUrl)) {
      errors.push(`${envName} deployment #${dep.id} 缺少有效 https environment_url`);
    }
    return dep;
  };
  const app = inspectEnv('github-pages', appDeps);
  const docs = inspectEnv('github-pages-docs', docsDeps);
  return { ok: errors.length === 0, errors, app, docs };
}

export function evaluateHttpProbe({ name, url, code, bytes, bodySample = '', expectPattern = null, allowedCodes = [200] }) {
  const errors = [];
  if (!allowedCodes.includes(Number(code))) {
    errors.push(`${name} HTTP 状态异常：${code}（期望 ${allowedCodes.join('/')}）`);
  }
  if (Number(bytes || 0) <= 0 && !allowedCodes.includes(302)) {
    errors.push(`${name} 响应体为空（0 字节）`);
  }
  if (expectPattern && !expectPattern.test(bodySample)) {
    errors.push(`${name} 响应内容未命中预期特征 ${expectPattern}`);
  }
  return { ok: errors.length === 0, name, url, code: Number(code), bytes: Number(bytes || 0), errors };
}

export function parseCliArgs(argv) {
  const opts = {
    tag: '',
    repo: '',
    asset: DEFAULT_ASSET_NAME,
    wait: false,
    timeoutSec: 900,
    pollSec: 3,
    out: '',
    logDir: DEFAULT_LOG_DIR,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--wait') opts.wait = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (a === '--asset' && argv[i + 1]) opts.asset = argv[++i];
    else if (a === '--timeout-sec' && argv[i + 1]) opts.timeoutSec = Number(argv[++i]);
    else if (a === '--poll-sec' && argv[i + 1]) opts.pollSec = Number(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--log-dir' && argv[i + 1]) opts.logDir = path.resolve(argv[++i]);
    else if (a.startsWith('--tag=')) opts.tag = a.slice(6);
    else if (a.startsWith('--repo=')) opts.repo = a.slice(7);
    else if (a.startsWith('--asset=')) opts.asset = a.slice(8);
    else if (a.startsWith('--timeout-sec=')) opts.timeoutSec = Number(a.slice(14));
    else if (a.startsWith('--poll-sec=')) opts.pollSec = Number(a.slice(11));
    else if (a.startsWith('--out=')) opts.out = a.slice(6);
    else if (a.startsWith('--log-dir=')) opts.logDir = path.resolve(a.slice(10));
  }
  return opts;
}

function runCmd(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeoutMs ?? 30000,
  }).trim();
}

function runGhJson(args) {
  const out = runCmd('gh', args);
  return out ? JSON.parse(out) : null;
}

function resolveDefaultTag() {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return `v${pkg.version}`;
}

function resolveRemoteSha(tag) {
  const localSha = runCmd('git', ['rev-parse', `${tag}^{commit}`]);
  const lsRemote = runCmd('git', ['ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  const lines = lsRemote.split(/\r?\n/).filter(Boolean);
  const peeled = lines.find((l) => l.includes('^{}'));
  const direct = lines[0] || '';
  const remoteSha = (peeled || direct).split(/\s+/)[0] || '';
  return { localSha, remoteSha };
}

function fetchWorkflowStatus(repo, workflow, sha, branch = '') {
  const runs = runGhJson([
    'run', 'list',
    '--repo', repo,
    '--workflow', workflow,
    '--commit', sha,
    '--limit', '10',
    '--json', 'databaseId,headSha,headBranch,status,conclusion,url,createdAt',
  ]);
  return evaluateWorkflowRuns({ workflow, sha, branch, runs });
}

/**
 * 直接使用官方 `gh run watch --compact --exit-status` 实时流式监听远端 run，
 * 边输出到终端边实时写入本地固定日志文件，禁止手写 sleep 轮询循环。
 */
function watchRunLive(repo, runId, workflow, liveLogPath, { intervalSec = 3, timeoutMs = 900000, quiet = false } = {}) {
  return new Promise((resolve) => {
    appendFileSync(liveLogPath, `\n=== [${new Date().toISOString()}] gh run watch ${workflow} (${runId}) ===\n`, 'utf8');
    const child = spawn('gh', [
      'run', 'watch', String(runId),
      '--repo', repo,
      '--compact',
      '--exit-status',
      '-i', String(Math.max(1, intervalSec)),
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, Math.max(5000, timeoutMs));

    const forward = (chunk, isErr) => {
      const text = chunk.toString('utf8');
      appendFileSync(liveLogPath, text, 'utf8');
      if (!quiet) (isErr ? process.stderr : process.stdout).write(text);
    };
    child.stdout.on('data', (c) => forward(c, false));
    child.stderr.on('data', (c) => forward(c, true));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1 });
    });
  });
}

/**
 * 官方 `gh run view --log` / `--log-failed` 将云端完整作业日志回传落盘到本地固定路径。
 */
function saveCloudRunLog(repo, runId, tag, workflow, logDir, failed) {
  if (!runId) return '';
  mkdirSync(logDir, { recursive: true });
  const safeWf = workflow.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const dest = path.join(logDir, `${tag}-${safeWf}-${runId}.log`);
  const args = ['run', 'view', String(runId), '--repo', repo, failed ? '--log-failed' : '--log'];
  try {
    const out = execFileSync('gh', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 20 * 1024 * 1024, timeout: 60000 });
    writeFileSync(dest, out, 'utf8');
    return path.relative(ROOT, dest);
  } catch (err) {
    const fallback = ((err.stdout || '') + (err.stderr || '')).trim();
    if (fallback) writeFileSync(dest, fallback + '\n', 'utf8');
    return path.relative(ROOT, dest);
  }
}

async function waitForWorkflows(repo, sha, tag, opts) {
  const workflows = ['checks.yml', 'release.yml', 'deploy.yml'];
  const liveLogPath = path.join(opts.logDir, `live-${tag}.log`);
  mkdirSync(opts.logDir, { recursive: true });
  writeFileSync(liveLogPath, `[verify:release] repo=${repo} tag=${tag} sha=${sha} started=${new Date().toISOString()}\n`, 'utf8');

  let statuses = workflows.map((wf) => fetchWorkflowStatus(repo, wf, sha, tag));
  if (opts.wait) {
    // 若某条刚推送还没创建 runId，借短等待重取一次（最多 3 次 × 2s 用 gh run list 取到 ID 后交由 gh run watch）
    for (let attempt = 0; attempt < 5 && statuses.some((s) => !s.runId); attempt += 1) {
      await new Promise((r) => setTimeout(r, 2000));
      statuses = workflows.map((wf) => fetchWorkflowStatus(repo, wf, sha, tag));
    }
    const pendingRuns = statuses.filter((s) => s.runId && s.state === 'pending');
    if (pendingRuns.length) {
      await Promise.all(pendingRuns.map((s) => watchRunLive(repo, s.runId, s.workflow, liveLogPath, {
        intervalSec: opts.pollSec,
        timeoutSec: opts.timeoutSec,
        timeoutMs: Math.max(5, opts.timeoutSec) * 1000,
        quiet: opts.json,
      })));
      statuses = workflows.map((wf) => fetchWorkflowStatus(repo, wf, sha, tag));
    }
  }

  for (const s of statuses) {
    if (s.runId) {
      s.cloudLog = saveCloudRunLog(repo, s.runId, tag, s.workflow, opts.logDir, s.state === 'fail');
    }
  }
  const ok = statuses.every((s) => s.state === 'pass');
  return { ok, statuses, liveLog: path.relative(ROOT, liveLogPath) };
}

function probeDeploymentEnv(repo, envName) {
  const deps = runGhJson(['api', `repos/${repo}/deployments?environment=${envName}&per_page=10`]) || [];
  const enriched = [];
  for (const dep of deps) {
    const statuses = runGhJson(['api', `repos/${repo}/deployments/${dep.id}/statuses?per_page=5`]) || [];
    const latest = statuses[0] || {};
    enriched.push({
      id: dep.id,
      sha: dep.sha,
      latestState: latest.state || '',
      environmentUrl: latest.environment_url || '',
    });
  }
  return enriched;
}

function curlProbe(name, url, { follow = true, expectPattern = null, allowedCodes = [200] } = {}) {
  const marker = '__HTTP_META__';
  const args = [
    '-sS',
    '-m', String(HTTP_TIMEOUT_SEC),
    ...(follow ? ['-L'] : []),
    '-w', `\n${marker}%{http_code}|%{size_download}`,
    url,
  ];
  try {
    const out = execFileSync('curl', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: (HTTP_TIMEOUT_SEC + 5) * 1000,
    });
    const idx = out.lastIndexOf(`\n${marker}`);
    const body = idx >= 0 ? out.slice(0, idx) : out;
    const meta = idx >= 0 ? out.slice(idx + marker.length + 1).trim() : '0|0';
    const [codeStr, sizeStr] = meta.split('|');
    return evaluateHttpProbe({
      name,
      url,
      code: Number(codeStr || 0),
      bytes: Number(sizeStr || Buffer.byteLength(body)),
      bodySample: body.slice(0, 8192),
      expectPattern,
      allowedCodes,
    });
  } catch (err) {
    return {
      ok: false,
      name,
      url,
      code: 0,
      bytes: 0,
      errors: [`${name} 请求异常: ${(err.stderr || err.message || '').trim()}`],
    };
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const tag = opts.tag || resolveDefaultTag();
  const repo = opts.repo || parseGithubRepoFromRemote(runCmd('git', ['remote', 'get-url', 'origin']));
  if (!repo) {
    console.error('无法从 origin remote 解析 GitHub 仓库，请传入 --repo owner/name');
    process.exit(2);
  }

  const report = {
    checkedAt: new Date().toISOString(),
    repo,
    tag,
    sha: '',
    remoteTagMatch: false,
    workflows: [],
    release: null,
    deployments: null,
    httpProbes: [],
    ok: false,
    errors: [],
  };

  try {
    const { localSha, remoteSha } = resolveRemoteSha(tag);
    report.sha = localSha;
    report.remoteSha = remoteSha;
    report.remoteTagMatch = Boolean(localSha && remoteSha && localSha === remoteSha);
    if (!report.remoteTagMatch) {
      report.errors.push(`tag ${tag} 本地 SHA (${localSha}) 与远端 origin SHA (${remoteSha || '缺失'}) 不一致`);
    }

    if (report.remoteTagMatch) {
      const wfResult = await waitForWorkflows(repo, localSha, tag, opts);
      report.workflows = wfResult.statuses;
      report.liveLog = wfResult.liveLog;
      if (!wfResult.ok) {
        for (const s of wfResult.statuses) {
          if (s.state !== 'pass') {
            report.errors.push(`工作流 ${s.workflow} 未成功（status=${s.status}, conclusion=${s.conclusion}, runId=${s.runId || 'none'}）`);
          }
        }
      }

      let relRaw = null;
      try {
        relRaw = runGhJson([
          'release', 'view', tag, '--repo', repo,
          '--json', 'tagName,name,isDraft,isPrerelease,url,assets',
        ]);
      } catch (err) {
        report.errors.push(`gh release view ${tag} 失败: ${(err.stderr || err.message || '').trim()}`);
      }
      const relVerdict = evaluateReleasePayload({
        tag,
        release: relRaw,
        expectedAssetName: opts.asset,
      });
      report.release = relVerdict;
      report.errors.push(...relVerdict.errors);

      const appDeps = probeDeploymentEnv(repo, 'github-pages');
      const docsDeps = probeDeploymentEnv(repo, 'github-pages-docs');
      const depVerdict = evaluateDeploymentsPayload({ appDeps, docsDeps });
      report.deployments = depVerdict;
      report.errors.push(...depVerdict.errors);

      if (depVerdict.app?.environmentUrl) {
        const appProbe = curlProbe('Pages 应用根页', depVerdict.app.environmentUrl, {
          expectPattern: /<div[^>]+id=["']app["']|ST-pack-transfer/i,
        });
        report.httpProbes.push(appProbe);
        report.errors.push(...appProbe.errors);
      }
      if (depVerdict.docs?.environmentUrl) {
        const docsProbe = curlProbe('Pages 文档站', depVerdict.docs.environmentUrl, {
          expectPattern: /ST-pack-transfer|<!DOCTYPE html>/i,
        });
        report.httpProbes.push(docsProbe);
        report.errors.push(...docsProbe.errors);
      }
      if (relVerdict.asset?.url) {
        const assetProbe = curlProbe('Release 离线 HTML 资产', relVerdict.asset.url, {
          follow: false,
          allowedCodes: [200, 302],
        });
        report.httpProbes.push(assetProbe);
        report.errors.push(...assetProbe.errors);
      }
    }
  } catch (err) {
    report.errors.push(`校验异常: ${(err.stderr || err.message || String(err)).trim()}`);
  }

  report.ok = report.errors.length === 0;
  const outPath = opts.out || path.join(ROOT, '.trellis', 'audit', `release-verify-${tag}.json`);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`GitHub 发版实证校验 [${repo} @ ${tag}]`);
    console.log(`- Commit SHA: ${report.sha || '未知'} (远端匹配: ${report.remoteTagMatch})`);
    for (const w of report.workflows) {
      const logPart = w.cloudLog ? ` [日志: ${w.cloudLog}]` : '';
      console.log(`- Workflow ${w.workflow}: ${w.status} / ${w.conclusion} (run_id=${w.runId ?? 'none'}) ${w.url}${logPart}`);
    }
    if (report.liveLog) console.log(`- 实时流日志: ${report.liveLog}`);
    if (report.release) {
      console.log(`- Release ${tag}: ok=${report.release.ok}, asset=${report.release.asset?.name || '无'} (${report.release.asset?.size || 0} B) ${report.release.url || ''}`);
    }
    if (report.deployments) {
      console.log(`- Deployments: app=${report.deployments.app?.latestState || '缺失'} (${report.deployments.app?.environmentUrl || ''}), docs=${report.deployments.docs?.latestState || '缺失'} (${report.deployments.docs?.environmentUrl || ''})`);
    }
    for (const p of report.httpProbes) {
      console.log(`- HTTP ${p.name}: code=${p.code}, bytes=${p.bytes}, ok=${p.ok} (${p.url})`);
    }
    console.log(`- 实证报告已落盘: ${path.relative(ROOT, outPath)}`);
    if (!report.ok) {
      console.error('✗ 发版验真未通过（禁止交接）：');
      for (const e of report.errors) console.error(`  - ${e}`);
    } else {
      console.log('✓ 发版远端实证全部通过，允许收尾交接。');
    }
  }

  process.exit(report.ok ? 0 : 1);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main();
