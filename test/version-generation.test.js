/**
 * 版本三档生成守卫（用户 2026-12-09 明令）
 *
 * 用户原话：
 * 「不是我说版本号，是必须要有动态生成版本号，区分开发版，预览版（pre，也发版），
 *   正式版（正式发版，含小版本热修版是必须发版的）」
 * 「最新提交无 tag 时直接显示提交，不假装版本号」
 *
 * 钉死三件事：
 * 1. 有正式 tag → version 就是版本号；
 * 2. 有预发布 tag → version 保留预发布段；
 * 3. 无 tag → version **就是提交短 sha**，绝不拼 `x.y.z-dev.sha` 这种假版本号。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pickVersionFromTags, resolveBuildVersion } from '../scripts/version.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 构造一个只返回固定输出的 exec 桩。 */
function stubExec(map) {
  return (cmd) => {
    if (cmd.includes('rev-parse')) return map.commit || 'abc1234';
    if (cmd.includes('git tag --points-at')) return (map.tags || []).join('\n');
    throw new Error(`未预期的命令：${cmd}`);
  };
}

describe('pickVersionFromTags · 从 tag 解析版本', () => {
  it('正式 tag ⇒ 纯版本号，kind=release', () => {
    expect(pickVersionFromTags(['v1.0.1'])).toEqual({ version: '1.0.1', prerelease: false });
  });

  it('预发布 tag ⇒ 保留预发布段', () => {
    expect(pickVersionFromTags(['v1.0.1-rc.1'])).toEqual({ version: '1.0.1-rc.1', prerelease: true });
  });

  it('同提交既有正式又有预发布 ⇒ 取正式版', () => {
    expect(pickVersionFromTags(['v1.0.1', 'v1.0.1-rc.1'])).toEqual({ version: '1.0.1', prerelease: false });
  });

  it('非版本 tag 一律忽略', () => {
    expect(pickVersionFromTags(['nightly', 'test-build', 'v1.0.1'])).toEqual({
      version: '1.0.1', prerelease: false,
    });
    expect(pickVersionFromTags(['nightly'])).toBeNull();
  });
});

describe('resolveBuildVersion · 三档取值', () => {
  it('无 tag ⇒ version 就是提交短 sha，不是假版本号', () => {
    const r = resolveBuildVersion({
      cwd: ROOT, baseVersion: '1.0.1', exec: stubExec({ commit: 'bad11a1', tags: [] }),
    });
    expect(r.kind).toBe('dev');
    expect(r.version).toBe('bad11a1');
    /* 绝不能出现 x.y.z-dev.sha 这类拼装版本号。 */
    expect(r.version).not.toMatch(/^\d+\.\d+\.\d+-dev\./);
    expect(r.version).not.toMatch(/^\d+\.\d+\.\d+/);
  });

  it('正式 tag ⇒ version 是版本号', () => {
    const r = resolveBuildVersion({
      cwd: ROOT, baseVersion: '1.0.0', exec: stubExec({ commit: 'fff0000', tags: ['v1.0.1'] }),
    });
    expect(r).toMatchObject({ version: '1.0.1', kind: 'release' });
  });

  it('预发布 tag ⇒ version 带预发布段，kind=prerelease', () => {
    const r = resolveBuildVersion({
      cwd: ROOT, baseVersion: '1.0.0', exec: stubExec({ commit: 'eee0000', tags: ['v1.1.0-rc.2'] }),
    });
    expect(r).toMatchObject({ version: '1.1.0-rc.2', kind: 'prerelease' });
  });

  it('git 不可用 ⇒ 退化为基线版本且 kind=dev', () => {
    const r = resolveBuildVersion({
      cwd: ROOT, baseVersion: '1.0.1', exec: () => { throw new Error('no git'); },
    });
    expect(r.kind).toBe('dev');
    expect(r.version).toBe('1.0.1');
  });
});

describe('展示口径必须与生成口径一致', () => {
  it('版本脚本不再产出 -dev. 拼装前缀', () => {
    const src = readFileSync(join(ROOT, 'scripts/version.mjs'), 'utf8');
    expect(src).not.toMatch(/`\$\{String\(baseVersion[^`]*-dev\./);
  });

  it('页头开发版直接显示 APP_VERSION，不加 v 前缀', () => {
    const src = readFileSync(join(ROOT, 'src/ui/workbench-view.js'), 'utf8');
    expect(src).toMatch(/isDev \? APP_VERSION : `v\$\{APP_VERSION\}`/);
  });

  it('app-version 不再硬编码任何具体版本号（注释里的示例不算）', () => {
    const raw = readFileSync(join(ROOT, 'src/core/app-version.js'), 'utf8');
    /* 剥掉块注释与行注释，只留真正会执行的代码。 */
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/'1\.0\.\d+'/);
    expect(code).not.toMatch(/'v1\.0\.\d+'/);
  });
});
