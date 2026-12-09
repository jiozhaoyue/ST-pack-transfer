/**
 * 本插件自身的版本与发布提交。
 *
 * ## 版本号来源优先级（2026-12-09 用户明令：必须动态生成）
 *
 * 1. **构建期注入**：`vite.config.js` 通过 define 注入 `__APP_VERSION__` / `__APP_COMMIT__` /
 *    `__APP_VERSION_KIND__`，值由 `scripts/version.mjs` 从 git tag 现场推导。
 * 2. **生成文件**：`app-version.generated.js`（构建前写入），供宿主直装读取——
 *    直装没有构建步骤，此前硬编码回退到 `'1.0.0'`，哪怕早发了更高版本也永远显示 1.0.0。
 * 3. **最后的兜底**：仍取生成文件的基线版本，**绝不再写死某个具体版本号**。
 *
 * 三档语义见 `scripts/version.mjs` 顶部表格：正式 `1.0.1` / 预览 `1.0.1-rc.1` /
 * 开发 `1.0.1-dev.<sha>`。
 */

import {
  GENERATED_VERSION,
  GENERATED_COMMIT,
  GENERATED_KIND,
} from './app-version.generated.js';

/** 构建注入优先；否则用生成文件；两者都由同一脚本产出，不会各自漂移。 */
export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined'
  ? __APP_VERSION__
  : GENERATED_VERSION;

export const APP_COMMIT = typeof __APP_COMMIT__ !== 'undefined'
  ? __APP_COMMIT__
  : GENERATED_COMMIT;

/** `release` / `prerelease` / `dev`——UI 据此决定是否显示「开发版」标记。 */
export const APP_VERSION_KIND = typeof __APP_VERSION_KIND__ !== 'undefined'
  ? __APP_VERSION_KIND__
  : GENERATED_KIND;

/** 是否为需要提示「非正式版」的构建。 */
export const APP_IS_PRERELEASE = APP_VERSION_KIND !== 'release';
