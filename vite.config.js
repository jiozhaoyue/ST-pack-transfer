import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readBaseVersion, readBundledWhatsNew, resolveBuildVersion } from './scripts/version.mjs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const ROOT = new URL('.', import.meta.url);
let commit = 'dev';
let changelog = [];
let tagMap = {};
/* 版本三档（正式 / 预览 / 开发）由 scripts/version.mjs 从 git tag 现场推导，
   不再硬编码某个版本号。见 src/core/app-version.js 的说明。 */
let buildVersion = { version: pkg.version, commit, tags: [], kind: 'dev' };
try {
  buildVersion = resolveBuildVersion({ cwd: ROOT, baseVersion: readBaseVersion(ROOT) });
  commit = buildVersion.commit;
} catch { /* 版本推导失败时保留 package.json 基线 */ }
try {
  // 完整提交日志（最早 → 最新）；构建期注入，standalone 不依赖网络。
  changelog = execSync('git log --reverse --pretty=format:"%h|%ad|%s" --date=short', { cwd: ROOT })
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // 发布 tag → 提交映射：更新日志高亮发版提交（轻量 / 附注 tag 都兼容）。
  const tags = execSync('git for-each-ref --format="%(objectname) %(*objectname) %(refname:short)" refs/tags', { cwd: ROOT })
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of tags) {
    const [object, peeled, name] = line.split(/\s+/);
    if (!name || !/^v?\d+\.\d+\.\d+/.test(name)) continue;
    const sha = String(peeled || object || '').slice(0, 7);
    if (!sha) continue;
    (tagMap[sha] ||= []).push(name);
  }
} catch { /* 非 git 环境：保留发布提交回退与发布摘要 */ }

/* 本地服务唯一端口：dev / preview 共用；改这里或设置环境变量 PORT 即可。
   L0-16：5173 是 Vite 默认端口，禁止占用（env-sync 桌面应用的 Tauri devUrl 就是它）。 */
const LOCAL_PORT = Number(process.env.PORT) || 3040;

export default defineConfig({
  base: './',
  plugins: [vue()],
  define: {
    /* 版本三档由 scripts/version.mjs 从 git tag 现场推导：
       正式 1.0.1 / 预览 1.0.1-rc.1 / 开发 1.0.1-dev.<sha>。禁止硬编码。 */
    __APP_VERSION__: JSON.stringify(buildVersion.version),
    __APP_COMMIT__: JSON.stringify(buildVersion.commit),
    __APP_VERSION_KIND__: JSON.stringify(buildVersion.kind),
    __APP_CHANGELOG__: JSON.stringify(changelog),
    __APP_TAGS__: JSON.stringify(tagMap),
    __APP_WHATS_NEW__: JSON.stringify(readBundledWhatsNew(ROOT)),
  },
  worker: {
    format: 'es',
  },
  test: {
    // 测试期统一锁定 i18n 基准语言为 zh-CN。
    // 原因：Node 的 navigator.language 跟随宿主 LANG，GitHub Actions runner 是
    // en-US，而大量测试按契约断言具体文案。不锁会出现「本地全绿、CI 全红」，
    // 2026-12-08 v1.0.0 即因此被 release gate 拒绝发布。
    // 详见 test/helpers/i18n-setup.js 的完整说明。
    setupFiles: ['./test/helpers/i18n-setup.js'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.git/**', '**/.mcp-trash/**'],
  },
  // 端口显式声明 + strictPort（L0-16：禁止占用出厂/通用默认端口）。
  // dev 与 preview 共用 LOCAL_PORT：同一时间只跑一个本地服务，绝不再开第二端口。
  server: {
    port: LOCAL_PORT,
    strictPort: true,
  },
  preview: {
    port: LOCAL_PORT,
    strictPort: true,
  },
});
