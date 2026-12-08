/**
 * 条目准入裁决（纯逻辑，零 DOM / 零存储）。
 *
 * 存在原因：`transform.js` 的 `convert()` 与 `plan-preview.js` 的 `generatePlan()`
 * 是同一条管线的「执行」与「预测」两面，**两边各写了一套过滤顺序与判据**。
 * 结果是可复现的漂移（2026-12-05 审计）：
 * - 预测侧只读 `selection[category] === false`，不认识 `selection.worlds` /
 *   `selection.avatars` 这两个历史别名 ⇒ 用户按别名关掉世界书/头像时，
 *   预测显示「会打包」而产物里没有（或反之），用户以为丢数据；
 * - 预测侧完全不知道 `sanitizeShare` ⇒ 脱敏模式下预测的条目数与产物对不上；
 * - `.git` 策略在两侧顺序不同：执行侧要求「轻量清单模式优先于 gitMode」，
 *   预测侧却先判 gitMode ⇒ 同一 `.git/**` 条目在一侧报「按策略剔除」、
 *   另一侧报「清单模式」，队列里出现两条互相矛盾的说明。
 *
 * 本模块只做**裁决**，不做任何写入/读取/文案拼装：
 * 返回稳定 token（gate / category），文案仍由各层自己决定（预测侧与产物侧
 * 面向的读者不同，硬统一文案反而伤可读性）。
 */

// 常量与纯路径判据一律从**环外**的 categories.js 取。
// 历史教训：这里曾 `import { categoryOfHubPath, isBackupChatOrSnapshot } from './inspect.js'`，
// 而 `inspect.js` 又（静态）依赖 `plan-preview.js`，`plan-preview.js` 再回导本文件
// ⇒ 形成 `inspect → plan-preview → entry-planner → inspect` 环，模块初始化期
// 常量读到 undefined。两个判据都是纯字符串函数，直接住到 categories.js 才是根治。
import { CATEGORIES, categoryOfHubPath, isBackupChatOrSnapshot } from './categories.js';
import { isTavernBuiltinAsset } from './builtin-assets.js';
import { shouldDropForSanitizedShare } from './sanitize-share.js';
import {
  normalizeGitMode, isGitEntry, isGitMinimalKept, gitDropReason,
} from './git-policy.js';
import { GIT_MODES } from './export-modes.js';

/**
 * 判断条目是否属于开发垃圾、构建冗余或系统临时文件。
 *
 * 归属说明：本函数原先定义在 `transform.js`。但它是**准入裁决**的一部分，
 * 执行侧（`convert`）与预测侧（`generatePlan`）都必须用它，而 `entry-planner`
 * 又是两者的共同依赖 ⇒ 留在 `transform.js` 会形成
 * `entry-planner → transform → entry-planner` 的循环导入。
 * 故下沉到本模块，`transform.js` 仅做再导出，既有引用路径与语义零变化。
 *
 * @param {string} hubPath hub 路径
 * @param {object} [options]
 * @param {boolean} [options.keepDevFiles] 是否保留开发与构建文件
 * @param {boolean} [options.keepAll] 是否保留所有内容
 * @param {boolean} [options.isExtensionPkg] 是否扩展包路径（.git/node_modules 交还各自策略门）
 * @returns {boolean}
 */
export function isJunkOrDevFile(hubPath, { keepDevFiles = false, keepAll = false, isExtensionPkg = false } = {}) {
  if (keepAll) return false;

  const fileName = hubPath.slice(hubPath.lastIndexOf('/') + 1);

  // 1. 系统级垃圾文件（任何情况均默认剔除）
  if (
    fileName === '.DS_Store'
    || fileName === 'Thumbs.db'
    || fileName === 'desktop.ini'
    || hubPath.startsWith('__MACOSX/')
    || hubPath.includes('/__MACOSX/')
    || fileName.endsWith('.tmp')
  ) {
    return true;
  }

  // 2. 开发与构建冗余（当 !keepDevFiles 时剔除）
  if (!keepDevFiles) {
    // 依赖目录与测试目录
    // node_modules：扩展包内可能是随包发布的运行期依赖（如 src/iframe/node_modules/log.js），
    //   默认丢弃会破坏扩展功能 ⇒ 扩展路径豁免，非扩展路径行为不变。
    if (
      (!isExtensionPkg && (hubPath.includes('/node_modules/') || hubPath.startsWith('node_modules/')))
      || hubPath.includes('/test/')
      || hubPath.includes('/tests/')
      || hubPath.includes('/__tests__/')
      || hubPath.includes('/coverage/')
    ) {
      return true;
    }

    // 构建与工程配置文件
    if (
      fileName.startsWith('webpack.config.')
      || fileName.startsWith('vite.config.')
      || fileName.startsWith('rollup.config.')
      || fileName.startsWith('tsconfig.')
      || fileName === 'tsconfig.json'
      || fileName === '.babelrc'
      || fileName.startsWith('babel.config.')
    ) {
      return true;
    }

    // 源码映射与测试脚本
    if (
      fileName.endsWith('.map')
      || fileName.endsWith('.spec.js')
      || fileName.endsWith('.test.js')
      || fileName.endsWith('.spec.ts')
      || fileName.endsWith('.test.ts')
    ) {
      return true;
    }

    // Git 运行时冗余 (logs/、hooks/、refs/original/)。
    // 扩展包内路径豁免：.git/** 的去留整体交还 gitMode 策略门（KEEP 全留 / MINIMAL 按最小集 /
    // STRIP 全去），避免「KEEP=全留」语义被此处先手清洗击穿；非扩展路径行为不变。
    if (
      !isExtensionPkg && (
        hubPath.includes('/.git/logs/')
        || hubPath.includes('/.git/hooks/')
        || hubPath.includes('/.git/refs/original/')
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 类目历史别名：`worlds` / `avatars` 分别是 `lorebooks` / `assets` 的旧 UI 键名。
 *
 * 为什么不能删别名：旧版本把勾选状态持久化在 IndexedDB / localStorage 里，
 * 用户升级后仍带着 `{ worlds: false }`。只认新键等于「用户明明关了世界书，
 * 世界书却被打进包」——这是数据语义错误，不是界面小瑕疵。
 */
export const CATEGORY_ALIASES = Object.freeze({
  worlds: CATEGORIES.LOREBOOKS,
  avatars: CATEGORIES.ASSETS,
});

/**
 * 条目所属的**勾选类目**。
 *
 * 全局扩展的 hub 路径已归一为 `extensions/<n>`（图表归并与产物平铺都依赖它），
 * 因此类目不能只看路径 —— 必须按 `extScope` 还原，否则 `selection.globalExtensions`
 * 对全局扩展恒失效。
 *
 * @param {{hubPath?: string, kind?: string, extScope?: string}|null} routed `routeSource` 的产物
 * @returns {string|null} 类目键；无法归类时为 null
 */
export function resolveSelectionCategory(routed) {
  if (!routed || typeof routed !== 'object') return null;
  if (routed.kind === 'extension-pkg' && routed.extScope === 'global') {
    return CATEGORIES.GLOBAL_EXTENSIONS;
  }
  const hubPath = typeof routed.hubPath === 'string' ? routed.hubPath : '';
  if (!hubPath) return null;
  return categoryOfHubPath(hubPath) || null;
}

/**
 * 该勾选类目是否被用户显式关闭（`=== false`；缺省一律视为开启）。
 *
 * 三项判据，顺序固定：
 * 1. 类目自身为 `false`；
 * 2. 类目是 `lorebooks` 且旧别名 `worlds === false`；
 * 3. 类目是 `assets` 且旧别名 `avatars === false`。
 *
 * `extensions === false` 由调用方以「类目名就是 extensions」的形式自然覆盖，
 * 不再单独判断 —— 旧实现在两处各加了 `cat === 'extensions'` 的特例，重复且易漂移。
 *
 * @param {object|null|undefined} selection
 * @param {string|null} category
 * @returns {boolean}
 */
export function isCategoryOff(selection, category) {
  if (!selection || typeof selection !== 'object' || !category) return false;
  if (selection[category] === false) return true;
  for (const [alias, real] of Object.entries(CATEGORY_ALIASES)) {
    if (real === category && selection[alias] === false) return true;
  }
  return false;
}

/** 裁决闸门 token（稳定标识；文案由调用方决定）。 */
export const DROP_GATES = Object.freeze({
  BUILTIN_ASSET: 'builtin-asset',
  JUNK_DEV: 'junk-dev',
  EXCLUDED_PATH: 'excluded-path',
  BACKUP: 'backup',
  SELECTION: 'selection',
  SANITIZE_SHARE: 'sanitize-share',
});

/**
 * 判断单个条目是否应被「通用闸门」剔除。
 *
 * 闸门顺序**必须与执行侧一致**（这决定了报告里出现哪条理由）：
 * 原生固定资产 → 开发垃圾 → 单文件排除 → 备份 → 类目勾选 → 脱敏分发。
 *
 * 扩展作用域去重、引擎互转、断点续传等**不在本函数内**：它们的判据依赖
 * 全包预扫结果或本轮运行时状态，属于调用方上下文，硬塞进来会让本模块
 * 不再纯净（也会让预测侧误判）。
 *
 * @param {object} params
 * @param {{hubPath: string, kind?: string, extScope?: string, reason?: string}} params.routed
 * @param {string} params.entryName 源条目名（用于单文件排除的两种键名）
 * @param {object} [params.options]
 * @param {boolean} [params.options.pruneBuiltinAssets]
 * @param {boolean} [params.options.keepDevFiles]
 * @param {boolean} [params.options.keepAll]
 * @param {boolean} [params.options.includeCache]
 * @param {boolean} [params.options.includeBackups]
 * @param {boolean} [params.options.sanitizeShare]
 * @param {Set<string>|null} [params.options.excludedPaths]
 * @param {object|null} [params.options.selection]
 * @returns {{drop: boolean, gate: string|null, category: string|null, reason?: string}}
 *   `reason` 只在脱敏闸门给出（它自带可读原因码）；其余闸门的文案由调用方决定。
 */
export function evaluateDropGates({ routed, entryName, options = {} }) {
  const opts = options && typeof options === 'object' ? options : {};
  const safeRouted = routed && typeof routed === 'object' ? routed : { hubPath: '' };
  const hubPath = typeof safeRouted.hubPath === 'string' ? safeRouted.hubPath : '';
  const category = resolveSelectionCategory(safeRouted);
  const mk = (drop, gate, reason) => ({
    drop, gate, category, ...(reason ? { reason } : {}),
  });

  // 1. 酒馆原生固定资产（默认背景 / 主题 / 预设）—— 智能剔除
  if (opts.pruneBuiltinAssets && hubPath && isTavernBuiltinAsset(hubPath)) {
    return mk(true, DROP_GATES.BUILTIN_ASSET);
  }

  // 2. 开发 / 构建垃圾。扩展包路径传 isExtensionPkg：.git/** 与 node_modules/**
  //    交还各自策略门，其余设计内清洗维持不变。
  if (hubPath && isJunkOrDevFile(hubPath, {
    keepDevFiles: opts.keepDevFiles === true,
    keepAll: opts.keepAll === true,
    isExtensionPkg: safeRouted.kind === 'extension-pkg',
  })) {
    return mk(true, DROP_GATES.JUNK_DEV);
  }

  // 3. 单文件细粒度排除（可穿透树形勾选）：源条目名与 hub 路径两种键都认
  const excluded = opts.excludedPaths;
  if (excluded && typeof excluded.has === 'function') {
    if ((typeof entryName === 'string' && excluded.has(entryName)) || (hubPath && excluded.has(hubPath))) {
      return mk(true, DROP_GATES.EXCLUDED_PATH);
    }
  }

  // 4. 历史备份快照 / 备份聊天记录（默认不含）
  if (hubPath && isBackupChatOrSnapshot(hubPath)) {
    if (!opts.includeBackups && !opts.keepAll) return mk(true, DROP_GATES.BACKUP);
  }

  // 5. 类目勾选（含 worlds / avatars 历史别名）
  if (isCategoryOff(opts.selection, category)) {
    return mk(true, DROP_GATES.SELECTION);
  }

  // 6. 个人脱敏分发（物理剔除角色卡与凭据，放行聊天记录）
  if (opts.sanitizeShare && hubPath) {
    const verdict = shouldDropForSanitizedShare(hubPath);
    if (verdict && verdict.drop) {
      return mk(true, DROP_GATES.SANITIZE_SHARE, verdict.reason);
    }
  }

  return mk(false, null);
}

/**
 * 同名扩展去重裁决：宿主加载语义是「用户级优先」
 * （ST / Luker 源码注释原文 `In case of a conflict, the extension will be loaded from the user folder`，
 * TT 亦为 local 优先）。
 *
 * 故**用户级存在时，全局副本不写**。方向不可颠倒：旧实现曾反过来丢弃用户级、
 * 只留第三方副本，导致用户自己改过的扩展被包里的旧全局副本覆盖。
 *
 * @param {object} params
 * @param {{kind?: string, extScope?: string}|null} params.routed
 * @param {string} params.extFolder 扩展目录名
 * @param {Set<string>} [params.userExtFolders] 全包预扫到的用户级扩展目录名
 * @returns {boolean} true 表示该条目应作为「被用户级覆盖的全局副本」跳过
 */
export function isShadowedByUserScope({ routed, extFolder, userExtFolders }) {
  if (!routed || routed.kind !== 'extension-pkg') return false;
  if ((routed.extScope || 'user') !== 'global') return false;
  if (!extFolder || !userExtFolders || typeof userExtFolders.has !== 'function') return false;
  return userExtFolders.has(extFolder);
}

/** `.git` 条目裁决结果 token。 */
export const GIT_DISPOSITIONS = Object.freeze({
  /** 不是 `.git` 条目，走普通路径。 */
  NONE: 'none',
  /** 保留并写出。 */
  KEEP: 'keep',
  /** 按 gitMode 策略剔除（原因由 `gitDropReason` 给出）。 */
  DROP: 'drop',
  /** 轻量清单模式下不写实体 —— **优先于** gitMode 判定。 */
  MANIFEST_ONLY: 'manifest-only',
});

/**
 * 单个 `.git/**` 条目的处置裁决（执行侧与预测侧唯一真源）。
 *
 * 顺序不可颠倒：**轻量清单模式优先于 gitMode**。旧预测侧先判 gitMode，
 * 于是清单模式下同一条目在预测里显示「按 git 策略剔除」、在产物侧显示
 * 「清单模式已记录不打包」，队列出现两条互相矛盾的说明。
 *
 * @param {object} params
 * @param {string} params.relPath 扩展内的相对路径（`extensionRelativePath` 的产物）
 * @param {string} [params.gitMode] 用户选择的 git 策略（会自动 normalize）
 * @param {boolean} [params.manifestOnly] 该扩展是否处于「只出清单」模式
 * @returns {{disposition: string, reason: string}}
 */
export function resolveGitEntryDisposition({ relPath, gitMode, manifestOnly = false }) {
  const path = typeof relPath === 'string' ? relPath : '';
  if (!path || !isGitEntry(path)) return { disposition: GIT_DISPOSITIONS.NONE, reason: '' };
  if (manifestOnly) return { disposition: GIT_DISPOSITIONS.MANIFEST_ONLY, reason: '' };

  const mode = normalizeGitMode(gitMode);
  if (mode === GIT_MODES.KEEP) return { disposition: GIT_DISPOSITIONS.KEEP, reason: '' };
  if (mode === GIT_MODES.MINIMAL && isGitMinimalKept(path)) {
    return { disposition: GIT_DISPOSITIONS.KEEP, reason: '' };
  }
  return { disposition: GIT_DISPOSITIONS.DROP, reason: gitDropReason(mode) };
}
