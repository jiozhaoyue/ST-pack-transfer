/**
 * 类目常量与**纯路径判据**（纯数据 / 纯函数，零依赖）。
 *
 * 存在原因（2026-12-05 首次发现真实循环导入、2026-12-06 复核仍有 3 条环）：
 * `inspect.js` 曾从 `plan-preview.js` 导入 `ACTIONS`/`generatePlan`，而
 * `plan-preview.js` 又依赖 `entry-planner.js`，`entry-planner.js` 再回导
 * `inspect.js` 的 `CATEGORIES` / `categoryOfHubPath` / `isBackupChatOrSnapshot`。
 * 环形成后常量在模块初始化阶段为 `undefined`
 * （实测 `TypeError: Cannot read properties of undefined (reading 'LOREBOOKS')`），
 * 整条转换链路直接加载失败。
 *
 * 修复方式不是「在环里小心求值」，而是**把纯数据与纯函数抽到环外**：本模块
 * 只有数据与不依赖任何其它模块的判定函数，任何层都能安全依赖它。
 * `inspect.js` 仅做再导出，既有引用路径与语义零变化。
 *
 * 本文件**不得** import 任何项目内模块——这是它作为「环外安全区」的唯一前提，
 * `test/no-core-cycles.test.js` 会静态断言这一点。
 */

/** 数据类目（图表 / 勾选 / 报告共用的一套键）。 */
export const CATEGORIES = Object.freeze({
  CHARACTERS: 'characters',
  CHATS: 'chats',
  LOREBOOKS: 'lorebooks',
  PRESETS: 'presets',
  SETTINGS: 'settings',
  SECRETS: 'secrets',
  ASSETS: 'assets',
  EXTENSIONS: 'extensions',
  GLOBAL_EXTENSIONS: 'globalExtensions',
  VECTORS: 'vectors',

  // 向后兼容别名（旧持久化状态里的键名）
  WORLDS: 'lorebooks',
  AVATARS: 'assets',
});

/** 类目展示名（UI 文案；core 只提供数据，颜色/排版由表现层决定）。 */
export const CATEGORY_LABELS = Object.freeze({
  [CATEGORIES.CHARACTERS]: '角色卡 (Characters)',
  [CATEGORIES.CHATS]: '聊天记录 (Chats)',
  [CATEGORIES.LOREBOOKS]: '世界书 (World Info)',
  [CATEGORIES.PRESETS]: '预设配置 (Presets & Prompts)',
  [CATEGORIES.SETTINGS]: '系统设置 (Settings)',
  [CATEGORIES.SECRETS]: 'API 密钥 (Secrets)',
  /* assets = **附件**（用户 2026-11-19 明令：不得叫成图片/素材）。
     Luker 的 assets 下已按用途细分（bgm / ambient / blip / live2d / vrm / character / temp），
     说明它是「附件桶」而非「图片桶」；图片只是其中一类。
     细分类型（image / audio / video / document / model / database / archive /
     other-binary / unknown）由体检与图表另行标注，不改这里的大类语义。 */
  [CATEGORIES.ASSETS]: '附件 (Assets)',
  [CATEGORIES.EXTENSIONS]: '用户扩展 (User Extensions)',
  [CATEGORIES.GLOBAL_EXTENSIONS]: '第三方扩展 (3rd-party Extensions)',
  [CATEGORIES.VECTORS]: '向量数据库 (Vectors)',
});

/* ============================================================================
 * 纯路径判据（环外安全区）
 * ----------------------------------------------------------------------------
 * `categoryOfHubPath` 与 `isBackupChatOrSnapshot` 原本住在 `inspect.js`，但
 * `entry-planner.js` 与 `plan-preview.js` 都需要它们——只要它们留在 inspect 里，
 * `entry-planner → inspect` 这条边就会与 `inspect → plan-preview` 组成环。
 * 两个函数都是**纯字符串判定、零 IO、零外部依赖**，属于可以安全下沉的范畴，
 * 故与常量一起放进本模块。`inspect.js` 再做导出，既有调用点零改动。
 * ==========================================================================*/

// BEGIN GENERATED UPSTREAM_TAXONOMY (do not edit manually; run npm run taxonomy:sync)
export const UPSTREAM_TAXONOMY = Object.freeze({
  exactFiles: Object.freeze({
    "custom_styles.css": "presets",
    "custom.css": "presets",
    "macros.json": "settings",
    "secrets.json": "secrets",
    "settings.json": "settings",
    "stats.json": "settings",
    "tauritavern-settings.json": "settings",
    "user_data.json": "settings",
  }),
  dirPrefixes: Object.freeze([
    Object.freeze(["public/scripts/extensions/third-party", "globalExtensions"]),
    Object.freeze(["_tauritavern/extension-sources", "globalExtensions"]),
    Object.freeze(["extensions/third-party", "globalExtensions"]),
    Object.freeze(["default_expressions", "assets"]),
    Object.freeze(["thumbnails/persona", "assets"]),
    Object.freeze(["KoboldAI Settings", "presets"]),
    Object.freeze(["thumbnails/avatar", "assets"]),
    Object.freeze(["NovelAI Settings", "presets"]),
    Object.freeze(["TextGen Settings", "presets"]),
    Object.freeze(["OpenAI Settings", "presets"]),
    Object.freeze(["textgen_presets", "presets"]),
    Object.freeze(["user/workflows", "assets"]),
    Object.freeze(["quick_replies", "presets"]),
    Object.freeze(["quick-replies", "presets"]),
    Object.freeze(["regex_scripts", "presets"]),
    Object.freeze(["thumbnails/bg", "assets"]),
    Object.freeze(["QuickReplies", "presets"]),
    Object.freeze(["User Avatars", "assets"]),
    Object.freeze(["backgrounds", "assets"]),
    Object.freeze(["expressions", "assets"]),
    Object.freeze(["group chats", "chats"]),
    Object.freeze(["user/images", "assets"]),
    Object.freeze(["characters", "characters"]),
    Object.freeze(["expression", "assets"]),
    Object.freeze(["extensions", "extensions"]),
    Object.freeze(["thumbnails", "assets"]),
    Object.freeze(["user/files", "assets"]),
    Object.freeze(["user/fonts", "assets"]),
    Object.freeze(["card-apps", "assets"]),
    Object.freeze(["reasoning", "presets"]),
    Object.freeze(["sysprompt", "presets"]),
    Object.freeze(["instruct", "presets"]),
    Object.freeze(["movingUI", "presets"]),
    Object.freeze(["backups", "settings"]),
    Object.freeze(["context", "presets"]),
    Object.freeze(["presets", "presets"]),
    Object.freeze(["scripts", "extensions"]),
    Object.freeze(["sprites", "assets"]),
    Object.freeze(["vectors", "vectors"]),
    Object.freeze(["assets", "assets"]),
    Object.freeze(["groups", "chats"]),
    Object.freeze(["sounds", "assets"]),
    Object.freeze(["speech", "assets"]),
    Object.freeze(["states", "settings"]),
    Object.freeze(["themes", "presets"]),
    Object.freeze(["worlds", "lorebooks"]),
    Object.freeze(["audio", "assets"]),
    Object.freeze(["chats", "chats"]),
    Object.freeze(["regex", "presets"]),
    Object.freeze(["voice", "assets"]),
    Object.freeze(["user", "assets"]),
  ]),
});
// END GENERATED UPSTREAM_TAXONOMY

/**
 * 判断指定 hub 路径所属的业务类目（严格由上游声明式真源 UPSTREAM_TAXONOMY 驱动，零手写散落规则）。
 * @param {string} hubPath
 * @returns {string|null}
 */
export function categoryOfHubPath(hubPath) {
  if (!hubPath || typeof hubPath !== 'string') return null;
  const norm = hubPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return null;
  if (Object.prototype.hasOwnProperty.call(UPSTREAM_TAXONOMY.exactFiles, norm)) {
    return UPSTREAM_TAXONOMY.exactFiles[norm];
  }
  for (const [prefix, category] of UPSTREAM_TAXONOMY.dirPrefixes) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return category;
    }
  }
  return null;
}

/**
 * 判断指定路径是否属于历史备份快照或聊天备份文件。
 *
 * 涵盖：
 * 1. `backups/` 或路径中含 `backups/` 目录；
 * 2. `chats/` 或 `group chats/` 下带备份特征的文件
 *    （`_backup` / `backup_` / `.bak` / `(backup)` / `[backup]`）。
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isBackupChatOrSnapshot(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const norm = filePath.replace(/\\/g, '/');

  // 1. 系统 / 用户级 backups 快照目录
  if (
    norm.startsWith('backups/')
    || norm === 'backups'
    || norm.includes('/backups/')
  ) {
    return true;
  }

  // 2. 聊天目录内的备份文件
  const isChatPath = norm.startsWith('chats/')
    || norm.includes('/chats/')
    || norm.startsWith('groups/')
    || norm.includes('/groups/')
    || norm.startsWith('group chats/')
    || norm.includes('/group chats/');

  if (isChatPath) {
    const filename = norm.split('/').pop() || '';
    if (
      /(?:^|[._\-\s])backup(?:[._\-\s]|$)/i.test(filename)
      || /_backup/i.test(filename)
      || /backup_/i.test(filename)
      || /\.bak$/i.test(filename)
      || /\.backup$/i.test(filename)
      || /\(backup\)/i.test(filename)
      || /\[backup\]/i.test(filename)
    ) {
      return true;
    }
  }

  return false;
}
