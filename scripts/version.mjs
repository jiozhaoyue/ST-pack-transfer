/**
 * 版本号动态生成（单一真源，2026-12-09 用户明令）
 *
 * ## 用户裁定原文
 *
 * 「不是我说版本号，是必须要有动态生成版本号，区分开发版，预览版（pre，也发版），
 *   正式版（正式发版，含小版本热修版是必须发版的）」
 *
 * ## 三档语义
 *
 * | 档位 | `version` 取值 | 界面显示 | 何时产生 | 发 Release |
 * |---|---|---|---|---|
 * | 正式版 | `1.0.1` | `v1.0.1` | 打正式 tag | 是（含热修小版本） |
 * | 预览版 | `1.0.1-rc.1` | `v1.0.1-rc.1` | 打预发布 tag（`-rc`/`-beta`/`-pre`） | 是（标记 prerelease） |
 * | 开发版 | **提交短 sha**（如 `bad11a1`） | `bad11a1` | 未打 tag 的普通提交 | 否 |
 *
 * ## 为什么开发版的 version 就是提交 sha
 *
 * 用户明令：「最新提交无 tag 时直接显示提交，不假装版本号」。
 * 因此开发档的 `version` 字段**本身就是短 sha**，不是 `1.0.1-dev.<sha>` 这种
 * 半版本号——后者的前半段是假的（那版根本没发布过），只会让界面与云端提交对不上。
 * 需要区分构建来源时看 `kind` 与 `commit` 字段，不用往 version 里塞前缀。
 *
 * ## 为什么必须动态
 *
 * 旧实现（`app-version.js`）在无构建注入时**硬编码回退到 `'1.0.0'`**，
 * 于是宿主直装（无构建步骤）永远显示 1.0.0，即使早已发了更高版本；
 * 云端是最新提交却带着旧版本号，用户看到「1.0.0」与「已更新到 v1.0.1」自相矛盾。
 *
 * 本模块在**构建期**由 `vite.config.js` 调用，从 git 现场推导：
 * - HEAD 上有正式 tag（`vX.Y.Z` 且无 pre-release 标识）→ 直接用它；
 * - HEAD 上有预发布 tag（`vX.Y.Z-rc.N` 等）→ 用它；
 * - HEAD 上没有 tag → 取 `package.json` 版本作为基线，拼 `-dev.<短 sha>`。
 *
 * 宿主直装没有构建步骤时，`app-version.js` 仍按 `typeof __APP_VERSION__` 判断；
 * 因此本模块同时把结果写进 `src/core/app-version.generated.js`（构建前生成），
 * 让直装也能拿到与 tag 一致的版本号，不再回退到硬编码常量。
 */

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

/** 预发布标识：出现在 tag 里即视为「预览版」，仍会发 Release 但标记为 prerelease。 */
const PRERELEASE_IDENTIFIERS = new Set(['rc', 'beta', 'pre', 'preview', 'alpha', 'dev', 'nightly']);

/** 语义化版本（可带预发布段）。 */
const SEMVER = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

/**
 * 解析 tag 列表，找出**指向当前提交**的版本。
 *
 * @param {string[]} tags 形如 `['v1.0.0', 'v1.0.1-rc.1']`
 * @returns {{version:string, prerelease:boolean}|null}
 */
export function pickVersionFromTags(tags) {
  const parsed = [];
  for (const raw of Array.isArray(tags) ? tags : []) {
    const m = String(raw || '').match(SEMVER);
    if (!m) continue;
    const core = m[1];
    const pre = m[2] || '';
    const isPre = Boolean(pre) && String(pre).split('.').some((seg) => PRERELEASE_IDENTIFIERS.has(seg.toLowerCase()));
    parsed.push({
      /* 保留完整预发布段：`1.0.1-rc.1` 而不是被截成 `1.0.1`。 */
      version: pre ? `${core}-${pre}` : core,
      prerelease: Boolean(pre),
      /* 稳定版优先于任何预发布版（同提交打了两类 tag 时取正式版）。 */
      priority: pre ? (isPre ? 1 : 2) : 0,
    });
  }
  if (!parsed.length) return null;
  parsed.sort((a, b) => {
    if (a.prerelease !== b.prerelease) return a.prerelease ? 1 : -1;
    return b.version.localeCompare(a.version, 'en', { numeric: true });
  });
  const top = parsed[0];
  return { version: top.version, prerelease: top.prerelease };
}

/**
 * 生成本次构建的版本号。
 *
 * @param {object} options
 * @param {string} options.cwd 仓库根
 * @param {string} options.baseVersion `package.json` 的版本（无 tag 时作基线）
 * @param {(cmd:string)=>string} [options.exec] 可注入的执行器（测试用）
 * @returns {{version:string, commit:string, tags:string[], kind:'release'|'prerelease'|'dev'}}
 */
export function resolveBuildVersion({ cwd, baseVersion, exec } = {}) {
  const run = exec || ((cmd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim());

  let commit = 'dev';
  let tags = [];
  try {
    commit = run('git rev-parse --short HEAD') || 'dev';
    const raw = run(`git tag --points-at ${commit}`);
    tags = raw ? raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    /* 非 git 环境：退化为纯基线版本。 */
    return { version: String(baseVersion || '0.0.0'), commit, tags, kind: 'dev' };
  }

  const fromTag = pickVersionFromTags(tags);
  if (fromTag) {
    return {
      version: fromTag.version,
      commit,
      tags,
      kind: fromTag.prerelease ? 'prerelease' : 'release',
    };
  }

  /* 无 tag：开发版。version **就是提交短 sha**，不拼假的版本号前缀
     （用户明令：最新提交无 tag 时直接显示提交，不假装版本号）。 */
  return {
    version: commit,
    commit,
    tags,
    kind: 'dev',
  };
}

/**
 * 把版本写入生成文件（供宿主直装读取，无需构建注入）。
 *
 * 该文件由构建脚本在 `npm run build` 前生成；`app-version.js` 优先读构建注入，
 * 其次读本生成文件的具名导出。
 */
export function writeGeneratedVersion({ cwd, info }) {
  const target = path.join(cwd, 'src/core/app-version.generated.js');
  const body = `/**
 * 由 scripts/version.mjs 自动生成，请勿手改。
 * 生成依据：当前提交上的 git tag。
 * 正式版 = 版本号（1.0.1）；预览版 = 带预发布段（1.0.1-rc.1）；开发版 = 提交短 sha。
 */
export const GENERATED_VERSION = ${JSON.stringify(info.version)};
export const GENERATED_COMMIT = ${JSON.stringify(info.commit)};
export const GENERATED_KIND = ${JSON.stringify(info.kind)};
`;
  writeFileSync(target, body, 'utf8');
  return target;
}


/** 读取仓库内中英双语结构化更新日志（docs/CHANGELOG.md 与 docs/CHANGELOG.en.md）。 */
export function readBundledWhatsNew(cwd) {
  const baseDir = cwd instanceof URL ? path.dirname(new URL("package.json", cwd).pathname) : cwd;
  const readOne = (rel) => {
    try {
      const p = path.join(baseDir, rel);
      return existsSync(p) ? readFileSync(p, "utf8") : "";
    } catch {
      return "";
    }
  };
  return {
    zh: readOne("docs/CHANGELOG.md"),
    en: readOne("docs/CHANGELOG.en.md"),
  };
}

/** 把双语结构化更新日志写入生成文件（供宿主直装零构建模式直接消费）。 */
export function writeGeneratedWhatsNew({ cwd }) {
  const data = readBundledWhatsNew(cwd);
  const target = path.join(cwd, 'src/core/whats-new.generated.js');
  const body = '/**\n * 由 scripts/version.mjs 从 docs/CHANGELOG.md 与 docs/CHANGELOG.en.md 自动生成，请勿手改。\n */\n'
    + 'export const GENERATED_WHATS_NEW_ZH = ' + JSON.stringify(data.zh) + ';\n'
    + 'export const GENERATED_WHATS_NEW_EN = ' + JSON.stringify(data.en) + ';\n';
  writeFileSync(target, body, 'utf8');
  return target;
}

/** 读取 package.json 的基线版本。 */
export function readBaseVersion(cwd) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** CLI：生成版本并写文件，同时打印供 CI 读取。 */
if (process.argv[1] && process.argv[1].endsWith('version.mjs')) {
  const cwd = process.cwd();
  const info = resolveBuildVersion({ cwd, baseVersion: readBaseVersion(cwd) });
  const written = writeGeneratedVersion({ cwd, info });
  const writtenWn = writeGeneratedWhatsNew({ cwd });
  /* CI 用它决定 Release 的 prerelease 标记与 --latest。 */
  console.log(`version=${info.version}`);
  console.log(`commit=${info.commit}`);
  console.log(`kind=${info.kind}`);
  console.log(`tags=${info.tags.join(',')}`);
  console.log(`generated=${path.relative(cwd, written)}`);
  /* 必须存在，否则后续步骤可能读到上一轮残留。 */
  if (!existsSync(written)) process.exit(1);
  if (!existsSync(writtenWn)) process.exit(1);
}
