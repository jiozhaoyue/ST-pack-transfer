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

/**
 * 判断指定 hub 路径所属的业务类目（对齐 ST / Luker 标准备份项）。
 * @param {string} hubPath
 * @returns {string|null}
 */
export function categoryOfHubPath(hubPath) {
  if (hubPath === 'secrets.json') return CATEGORIES.SECRETS;
  if (
    hubPath === 'settings.json'
    || hubPath === 'tauritavern-settings.json'
    || hubPath === 'stats.json'
    || hubPath === 'macros.json'
    || hubPath === 'user_data.json'
    || hubPath.startsWith('backups/')
    || hubPath === 'backups'
  ) {
    return CATEGORIES.SETTINGS;
  }
  if (hubPath.startsWith('characters/') || hubPath === 'characters') return CATEGORIES.CHARACTERS;
  if (
    hubPath.startsWith('chats/')
    || hubPath === 'chats'
    || hubPath.startsWith('groups/')
    || hubPath === 'groups'
    || hubPath.startsWith('group chats/')
    || hubPath === 'group chats'
  ) {
    return CATEGORIES.CHATS;
  }
  if (hubPath.startsWith('worlds/') || hubPath === 'worlds') return CATEGORIES.LOREBOOKS;
  if (
    hubPath.startsWith('OpenAI Settings/')
    || hubPath.startsWith('NovelAI Settings/')
    || hubPath.startsWith('presets/')
    || hubPath.startsWith('instruct/')
    || hubPath.startsWith('context/')
    || hubPath.startsWith('sysprompt/')
    || hubPath.startsWith('reasoning/')
    || hubPath.startsWith('themes/')
    || hubPath.startsWith('movingUI/')
    || hubPath.startsWith('QuickReplies/')
    || hubPath.startsWith('quick-replies/')
    || hubPath.startsWith('quick_replies/')
    || hubPath.startsWith('textgen_presets/')
    || hubPath.startsWith('regex/')
    || hubPath.startsWith('regex_scripts/')
    || hubPath === 'custom_styles.css'
    || hubPath === 'custom.css'
  ) {
    return CATEGORIES.PRESETS;
  }
  if (
    hubPath.startsWith('User Avatars/')
    || hubPath === 'User Avatars'
    || hubPath.startsWith('backgrounds/')
    || hubPath === 'backgrounds'
    || hubPath.startsWith('assets/')
    || hubPath === 'assets'
    || hubPath.startsWith('user/')
    || hubPath === 'user'
    || hubPath.startsWith('expressions/')
    || hubPath.startsWith('expression/')
    || hubPath.startsWith('default_expressions/')
    || hubPath.startsWith('sprites/')
    || hubPath.startsWith('speech/')
    || hubPath.startsWith('audio/')
    || hubPath.startsWith('sounds/')
    || hubPath.startsWith('voice/')
  ) {
    return CATEGORIES.ASSETS;
  }
  if (
    hubPath.startsWith('extensions/third-party/')
    || hubPath.startsWith('_tauritavern/extension-sources/')
    || hubPath.startsWith('public/scripts/extensions/third-party/')
  ) {
    return CATEGORIES.GLOBAL_EXTENSIONS;
  }
  if (
    hubPath.startsWith('extensions/')
    || hubPath === 'extensions'
    || hubPath.startsWith('scripts/')
  ) {
    return CATEGORIES.EXTENSIONS;
  }
  if (hubPath.startsWith('vectors/') || hubPath === 'vectors') {
    return CATEGORIES.VECTORS;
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
