/**
 * ST 分项回灌：包内条目 → 有序端点调用计划（纯逻辑，零 DOM / 零网络）。
 *
 * 存在原因（2026-12-06 审计实证）：SillyTavern **没有**任何整包恢复端点
 * （`/api/users/restore` 与 `/api/users/restore-backup` 在 ST 1.19.1 全仓不存在），
 * 但它提供了覆盖 10 类数据的**当前用户命名空间内**分项写入端点，普通用户即可调用。
 * 因此「ST 不能恢复」这个结论只对「整包」成立；「分项回灌」完全可行，而此前实现为零。
 *
 * 本模块只做**决策**，不做 IO：
 * - 输入：包内条目（`{ path, bytes }`）+ 选项；
 * - 输出：`{ ops, skipped, counts }`，`ops` 是**有序** `RestoreOp[]`：
 *   `{ category, endpoint, method, kind, path, dataKind, dependsOn }`。
 *
 * 顺序不可随意（`dependsOn` 是硬约束）：
 *  1. `settings.json` 先 `GET /api/settings/get` 读现状 → 本地深合并 → `POST /api/settings/save`。
 *     直接 PUT 会**清空**当前用户其它设置（`settings.js` 是整文件覆盖，不是字段合并）。
 *  2. 角色卡先于聊天：`chats/save` 会在 `chats/<name>/` 下落盘，而日志里
 *     `POST /api/characters/create` 会自动建该目录；先卡后聊可避免目录归属歧义。
 *  3. `groups/` 与 `group chats/` 互相独立，但都必须在 `worlds/` 之后——
 *     群组元数据引用世界书 name，世界书缺失不影响写入但影响宿主导入后的可用性。
 *
 * 明确不支持（一律进 `skipped` 并给出可读原因，绝不静默丢）：
 * - `assets/`、`user/files/`：ST 无字节上传端点（`assets/download` 只能从白名单 URL 拉）。
 * - `extensions/`、`public/scripts/extensions/`：只能 `extensions/install`（需 Git URL），
 *   实体代码不能直传 ⇒ 生成「安装清单」而非写文件。
 * - `thumbnails/`、`vectors/`、`backups/`：派生缓存 / 历史快照，导入后自动重建。
 * - 其它根散文件、`_engine_dump`：ST 无任意路径写端点。
 */

import { CATEGORIES } from './categories.js';
import { HOST_MATRIX } from './host-capabilities.js';

/** 分项回灌类目（与 `CATEGORIES` 对齐，另加 `groups` / `themes` 等端点专属类目）。 */
export const ST_RESTORE_CATEGORIES = Object.freeze({
  SETTINGS: 'settings',
  SECRETS: 'secrets',
  CHARACTERS: 'characters',
  CHATS: 'chats',
  GROUP_CHATS: 'groupChats',
  GROUPS: 'groups',
  LOREBOOKS: 'lorebooks',
  PRESETS: 'presets',
  THEMES: 'themes',
  MOVING_UI: 'movingUI',
  QUICK_REPLIES: 'quickReplies',
  BACKGROUNDS: 'backgrounds',
  USER_AVATARS: 'userAvatars',
  USER_IMAGES: 'userImages',
  EXTENSION_INSTALLS: 'extensionInstalls',
});

/** 端点契约（唯一真源；执行层与测试都引用这里，禁止各写一份字符串）。 */
export const ST_ENDPOINTS = Object.freeze({
  settingsGet: '/api/settings/get',
  settingsSave: '/api/settings/save',
  secretsWrite: '/api/secrets/write',
  charactersImport: '/api/characters/import',
  chatsSave: '/api/chats/save',
  groupChatSave: '/api/chats/group/save',
  groupsEdit: '/api/groups/edit',
  worldinfoImport: '/api/worldinfo/import',
  worldinfoEdit: '/api/worldinfo/edit',
  presetsSave: '/api/presets/save',
  themesSave: '/api/themes/save',
  movingUiSave: '/api/moving-ui/save',
  quickRepliesSave: '/api/quick-replies/save',
  backgroundsUpload: '/api/backgrounds/upload',
  avatarsUpload: '/api/avatars/upload',
  imagesUpload: '/api/images/upload',
  extensionsInstall: '/api/extensions/install',
});

/** 操作 kind（执行层按此分派适配器；不是 HTTP 方法）。 */
export const ST_OP_KINDS = Object.freeze({
  SETTINGS_MERGE: 'settings-merge',
  SECRETS_WRITE: 'secrets-write',
  CHARACTER_IMPORT: 'character-import',
  CHAT_SAVE: 'chat-save',
  GROUP_CHAT_SAVE: 'group-chat-save',
  GROUP_EDIT: 'group-edit',
  WORLDINFO_EDIT: 'worldinfo-edit',
  PRESET_SAVE: 'preset-save',
  THEME_SAVE: 'theme-save',
  MOVING_UI_SAVE: 'moving-ui-save',
  QUICK_REPLIES_SAVE: 'quick-replies-save',
  BACKGROUND_UPLOAD: 'background-upload',
  AVATAR_UPLOAD: 'avatar-upload',
  USER_IMAGE_UPLOAD: 'user-image-upload',
  EXTENSION_INSTALL: 'extension-install',
});

/** `dataKind`：执行层据此决定请求体形态（不靠猜 MIME）。 */
export const ST_DATA_KINDS = Object.freeze({
  JSON: 'json',
  JSONL: 'jsonl',
  BINARY: 'binary',
  TEXT: 'text',
});

/** 跳过原因码（i18n 侧可映射；core 只给稳定码 + 中文兜底句）。 */
export const ST_SKIP_REASONS = Object.freeze({
  NO_ENDPOINT: 'no-endpoint',
  DERIVED_CACHE: 'derived-cache',
  EXTENSION_NEEDS_GIT: 'extension-needs-git',
  ASSET_NO_UPLOAD: 'asset-no-upload',
  GLOBAL_EXTENSION_ADMIN: 'global-extension-admin',
  BACKUP_SNAPSHOT: 'backup-snapshot',
  UNSAFE_PATH: 'unsafe-path',
  UNSUPPORTED_LAYOUT: 'unsupported-layout',
});

/** 跳过原因的中文兜底文案（UI 直出；i18n 命中时优先用 key）。 */
export const ST_SKIP_REASON_TEXT = Object.freeze({
  [ST_SKIP_REASONS.NO_ENDPOINT]: 'ST 无对应写入端点',
  [ST_SKIP_REASONS.DERIVED_CACHE]: '派生缓存，导入后宿主自动重建',
  [ST_SKIP_REASONS.EXTENSION_NEEDS_GIT]: '扩展实体不能直传，需按 Git URL 重装',
  [ST_SKIP_REASONS.ASSET_NO_UPLOAD]: 'ST 无附件字节上传端点',
  [ST_SKIP_REASONS.GLOBAL_EXTENSION_ADMIN]: '全局扩展写入需 admin 且只能按 Git URL 安装',
  [ST_SKIP_REASONS.BACKUP_SNAPSHOT]: '历史备份快照，不参与回灌',
  [ST_SKIP_REASONS.UNSAFE_PATH]: '路径非法或不安全，已拒绝',
  [ST_SKIP_REASONS.UNSUPPORTED_LAYOUT]: '包布局不是 ST 摊平布局，需先转换',
});

/**
 * ST 预设目录 → `presets/save` 的 apiId（与 ST `preset-manager.js` 的
 * `presetManagers` 键同源；`PT_PRESET_DIRECTORIES` 是它的反向映射）。
 */
const PRESET_DIR_TO_API = Object.freeze({
  'koboldai settings': 'kobold',
  'novelai settings': 'novel',
  'textgen settings': 'textgenerationwebui',
  'openai settings': 'openai',
  'instruct': 'instruct',
  'context': 'context',
  'sysprompt': 'sysprompt',
  'reasoning': 'reasoning',
});

/** 无 apiId 的预设目录（各自有独立端点）。 */
const THEME_DIR = 'themes';
const MOVING_UI_DIR = 'movingui';
const QUICK_REPLIES_DIRS = ['quickreplies', 'quick-replies', 'quick_replies'];

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;

/** 归一 hub 路径：反斜杠 → 斜杠、去前导 `./` 与 `/`。 */
function normalizePath(path) {
  return String(path ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * 路径安全校验（拒绝绝对路径、盘符、`..` 段、控制字符）。
 * 与 `pt-archive.js` 的 `assertSafeArchivePath` 同判据，但这里**不抛**
 * ——计划层要求「跳过并说明」，不能因一个坏条目让整包计划失败。
 */
export function isSafeRestorePath(path) {
  const raw = String(path ?? '');
  if (!raw || raw.length > 500) return false;
  if (raw.includes('\\') || raw.startsWith('/') || /^[a-z]:/i.test(raw)) return false;
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false;
  }
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** 取目录名（小写，无尾部斜杠）。 */
function dirOf(path) {
  const slash = path.lastIndexOf('/');
  return slash > 0 ? path.slice(0, slash) : '';
}

/** 取文件名（含扩展名）。 */
function baseOf(path) {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** 去掉扩展名。 */
function stemOf(fileName) {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * 把一条条目归类成「要写什么」。**纯函数**，不做 IO。
 *
 * @param {string} path 归一后的 hub 路径
 * @returns {{category:string, op:object}|{skip:{category:string, reason:string}}}
 */
function classifyEntry(path) {
  const lower = path.toLowerCase();
  const dir = dirOf(lower);
  const base = baseOf(path);
  const ext = (base.match(/\.[^.]+$/)?.[0] || '').toLowerCase();

  // ---- 单例：设置 / 密钥 ----
  if (lower === 'settings.json') {
    return {
      category: ST_RESTORE_CATEGORIES.SETTINGS,
      op: {
        kind: ST_OP_KINDS.SETTINGS_MERGE,
        method: 'GET_THEN_POST',
        endpoint: ST_ENDPOINTS.settingsSave,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [ST_ENDPOINTS.settingsGet],
      },
    };
  }
  if (lower === 'secrets.json') {
    return {
      category: ST_RESTORE_CATEGORIES.SECRETS,
      op: {
        kind: ST_OP_KINDS.SECRETS_WRITE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.secretsWrite,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
      },
    };
  }

  // ---- 明确不支持（先判，避免被下面的宽前缀误收） ----
  if (lower.startsWith('assets/') || lower.startsWith('user/files/')) {
    return { skip: { category: CATEGORIES.ASSETS, reason: ST_SKIP_REASONS.ASSET_NO_UPLOAD } };
  }
  if (lower.startsWith('public/scripts/extensions/third-party/')) {
    return { skip: { category: CATEGORIES.GLOBAL_EXTENSIONS, reason: ST_SKIP_REASONS.GLOBAL_EXTENSION_ADMIN } };
  }
  if (lower.startsWith('extensions/')) {
    return { skip: { category: CATEGORIES.EXTENSIONS, reason: ST_SKIP_REASONS.EXTENSION_NEEDS_GIT } };
  }
  if (lower.startsWith('thumbnails/') || lower.startsWith('vectors/')) {
    return { skip: { category: lower.startsWith('vectors/') ? CATEGORIES.VECTORS : CATEGORIES.ASSETS, reason: ST_SKIP_REASONS.DERIVED_CACHE } };
  }
  if (lower.startsWith('backups/')) {
    return { skip: { category: CATEGORIES.SETTINGS, reason: ST_SKIP_REASONS.BACKUP_SNAPSHOT } };
  }

  // ---- 角色卡 ----
  if (lower.startsWith('characters/')) {
    if (!ext || ext === '.gitkeep') {
      return { skip: { category: CATEGORIES.CHARACTERS, reason: ST_SKIP_REASONS.NO_ENDPOINT } };
    }
    return {
      category: ST_RESTORE_CATEGORIES.CHARACTERS,
      op: {
        kind: ST_OP_KINDS.CHARACTER_IMPORT,
        method: 'POST',
        endpoint: ST_ENDPOINTS.charactersImport,
        dataKind: ST_DATA_KINDS.BINARY,
        dependsOn: [],
      },
    };
  }

  // ---- 聊天（按卡目录下的 .jsonl） ----
  if (lower.startsWith('group chats/')) {
    return {
      category: ST_RESTORE_CATEGORIES.GROUP_CHATS,
      op: {
        kind: ST_OP_KINDS.GROUP_CHAT_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.groupChatSave,
        dataKind: ST_DATA_KINDS.JSONL,
        dependsOn: [],
      },
    };
  }
  if (lower.startsWith('chats/')) {
    return {
      category: ST_RESTORE_CATEGORIES.CHATS,
      op: {
        kind: ST_OP_KINDS.CHAT_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.chatsSave,
        dataKind: ST_DATA_KINDS.JSONL,
        dependsOn: [ST_ENDPOINTS.charactersImport],
      },
    };
  }

  // ---- 群组元数据 ----
  if (lower.startsWith('groups/')) {
    return {
      category: ST_RESTORE_CATEGORIES.GROUPS,
      op: {
        kind: ST_OP_KINDS.GROUP_EDIT,
        method: 'POST',
        endpoint: ST_ENDPOINTS.groupsEdit,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [ST_ENDPOINTS.worldinfoEdit],
      },
    };
  }

  // ---- 世界书 ----
  if (lower.startsWith('worlds/')) {
    return {
      category: ST_RESTORE_CATEGORIES.LOREBOOKS,
      op: {
        kind: ST_OP_KINDS.WORLDINFO_EDIT,
        method: 'POST',
        endpoint: ST_ENDPOINTS.worldinfoEdit,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
      },
    };
  }

  // ---- 预设（按目录反查 apiId） ----
  const apiId = PRESET_DIR_TO_API[dir];
  if (apiId) {
    return {
      category: ST_RESTORE_CATEGORIES.PRESETS,
      op: {
        kind: ST_OP_KINDS.PRESET_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.presetsSave,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
        meta: { apiId },
      },
    };
  }
  if (lower.startsWith('presets/') || lower.startsWith('regex/') || lower.startsWith('regex_scripts/')) {
    // 正则脚本无独立写端点（随 settings 或扩展落盘），如实跳过。
    return { skip: { category: CATEGORIES.PRESETS, reason: ST_SKIP_REASONS.NO_ENDPOINT } };
  }

  // ---- 主题 / MovingUI / 快捷回复 ----
  if (dir === THEME_DIR) {
    return {
      category: ST_RESTORE_CATEGORIES.THEMES,
      op: {
        kind: ST_OP_KINDS.THEME_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.themesSave,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
      },
    };
  }
  if (dir === MOVING_UI_DIR) {
    return {
      category: ST_RESTORE_CATEGORIES.MOVING_UI,
      op: {
        kind: ST_OP_KINDS.MOVING_UI_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.movingUiSave,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
      },
    };
  }
  if (QUICK_REPLIES_DIRS.includes(dir)) {
    return {
      category: ST_RESTORE_CATEGORIES.QUICK_REPLIES,
      op: {
        kind: ST_OP_KINDS.QUICK_REPLIES_SAVE,
        method: 'POST',
        endpoint: ST_ENDPOINTS.quickRepliesSave,
        dataKind: ST_DATA_KINDS.JSON,
        dependsOn: [],
      },
    };
  }

  // ---- 背景 / 用户头像 / 人物设定图 ----
  if (lower.startsWith('backgrounds/')) {
    return {
      category: ST_RESTORE_CATEGORIES.BACKGROUNDS,
      op: {
        kind: ST_OP_KINDS.BACKGROUND_UPLOAD,
        method: 'POST',
        endpoint: ST_ENDPOINTS.backgroundsUpload,
        dataKind: ST_DATA_KINDS.BINARY,
        dependsOn: [],
      },
    };
  }
  if (lower.startsWith('user avatars/')) {
    return {
      category: ST_RESTORE_CATEGORIES.USER_AVATARS,
      op: {
        kind: ST_OP_KINDS.AVATAR_UPLOAD,
        method: 'POST',
        endpoint: ST_ENDPOINTS.avatarsUpload,
        dataKind: ST_DATA_KINDS.BINARY,
        dependsOn: [],
      },
    };
  }
  if (lower.startsWith('user/images/')) {
    if (!IMAGE_EXT_RE.test(base)) {
      return { skip: { category: CATEGORIES.ASSETS, reason: ST_SKIP_REASONS.NO_ENDPOINT } };
    }
    return {
      category: ST_RESTORE_CATEGORIES.USER_IMAGES,
      op: {
        kind: ST_OP_KINDS.USER_IMAGE_UPLOAD,
        method: 'POST',
        endpoint: ST_ENDPOINTS.imagesUpload,
        dataKind: ST_DATA_KINDS.BINARY,
        dependsOn: [],
      },
    };
  }

  // ---- 其它：ST 无任意路径写端点 ----
  return { skip: { category: CATEGORIES.SETTINGS, reason: ST_SKIP_REASONS.NO_ENDPOINT } };
}

/** 类目排序权重：数字小先执行（写盘顺序即依赖顺序）。 */
const CATEGORY_ORDER = Object.freeze({
  [ST_RESTORE_CATEGORIES.SETTINGS]: 0,
  [ST_RESTORE_CATEGORIES.SECRETS]: 1,
  [ST_RESTORE_CATEGORIES.CHARACTERS]: 2,
  [ST_RESTORE_CATEGORIES.LOREBOOKS]: 3,
  [ST_RESTORE_CATEGORIES.PRESETS]: 4,
  [ST_RESTORE_CATEGORIES.THEMES]: 5,
  [ST_RESTORE_CATEGORIES.MOVING_UI]: 6,
  [ST_RESTORE_CATEGORIES.QUICK_REPLIES]: 7,
  [ST_RESTORE_CATEGORIES.BACKGROUNDS]: 8,
  [ST_RESTORE_CATEGORIES.USER_AVATARS]: 9,
  [ST_RESTORE_CATEGORIES.USER_IMAGES]: 10,
  [ST_RESTORE_CATEGORIES.CHATS]: 11,
  [ST_RESTORE_CATEGORIES.GROUPS]: 12,
  [ST_RESTORE_CATEGORIES.GROUP_CHATS]: 13,
});

/**
 * 生成 ST 分项回灌计划（PLAN §1.2 冻结契约）。
 *
 * @param {Array<{path?:string, name?:string, fileName?:string, bytes?:Uint8Array,
 *   data?:Uint8Array, size?:number}>} entries 包内条目（`path` 与 `fileName` 二者其一）
 * @param {object} [options]
 * @param {string} [options.layout='st'] 包布局；非 ST 摊平布局（`st` / `l`）一律
 *   全部进 `skipped`，reason=`unsupported-layout`（禁止跨族盲目放行）
 * @param {boolean} [options.includeSecrets=true] 是否计划密钥回灌（含明文才有效）
 * @param {boolean} [options.includeExtensions=false] 是否输出扩展安装清单条目
 * @param {(path:string)=>boolean} [options.canRestore] 额外判据；返回 false 即跳过
 * @returns {{ops: Array<{category:string, endpoint:string, method:string, kind:string,
 *   path:string, dataKind:string, dependsOn:string[], size:number, meta?:object}>,
 *   skipped: Array<{path:string, category:string, reason:string, reasonText:string}>,
 *   counts: {total:number, planned:number, skipped:number, byCategory:object}}}
 */
export function buildStRestorePlan(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const opts = options && typeof options === 'object' ? options : {};
  const layout = String(opts.layout ?? 'st').trim().toLowerCase();
  const includeSecrets = opts.includeSecrets !== false;
  const includeExtensions = opts.includeExtensions === true;
  const canRestore = typeof opts.canRestore === 'function' ? opts.canRestore : null;

  const skipped = [];
  const pushSkip = (path, category, reason) => {
    skipped.push({
      path,
      category,
      reason,
      reasonText: ST_SKIP_REASON_TEXT[reason] || ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.NO_ENDPOINT],
    });
  };

  // 跨族盲目放行是审计点 C-1/C-2 的核心缺陷：布局非 ST 摊平族时不得生成任何写入计划。
  const layoutOk = layout === 'st' || layout === 'l';
  if (!layoutOk) {
    for (const entry of list) {
      const rawPath = normalizePath(entry?.path ?? entry?.fileName ?? entry?.name ?? '');
      pushSkip(rawPath, '', ST_SKIP_REASONS.UNSUPPORTED_LAYOUT);
    }
    return {
      ops: [],
      skipped,
      counts: { total: list.length, planned: 0, skipped: skipped.length, byCategory: {} },
    };
  }

  const ops = [];
  const seen = new Set();
  for (const entry of list) {
    const rawName = entry?.path ?? entry?.fileName ?? entry?.name ?? '';
    const path = normalizePath(rawName);
    if (!path) continue;

    // 重复条目（同名）只计划一次：后写入会覆盖前者，计划里保留两份会重复调端点。
    const dedupeKey = path.normalize('NFKC').toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (!isSafeRestorePath(path)) {
      pushSkip(path, '', ST_SKIP_REASONS.UNSAFE_PATH);
      continue;
    }
    if (canRestore && canRestore(path) === false) {
      pushSkip(path, '', ST_SKIP_REASONS.NO_ENDPOINT);
      continue;
    }

    const verdict = classifyEntry(path);
    if (verdict.skip) {
      pushSkip(path, verdict.skip.category, verdict.skip.reason);
      continue;
    }

    const { category, op } = verdict;
    if (category === ST_RESTORE_CATEGORIES.SECRETS && !includeSecrets) {
      pushSkip(path, category, ST_SKIP_REASONS.NO_ENDPOINT);
      continue;
    }
    if (category === ST_RESTORE_CATEGORIES.EXTENSIONS && !includeExtensions) {
      pushSkip(path, category, ST_SKIP_REASONS.EXTENSION_NEEDS_GIT);
      continue;
    }

    const bytes = entry?.bytes ?? entry?.data;
    const size = typeof entry?.size === 'number'
      ? entry.size
      : (bytes && typeof bytes.byteLength === 'number' ? bytes.byteLength : 0);

    ops.push({
      category,
      endpoint: op.endpoint,
      method: op.method,
      kind: op.kind,
      path,
      dataKind: op.dataKind,
      dependsOn: [...op.dependsOn],
      size,
      ...(op.meta ? { meta: { ...op.meta } } : {}),
    });
  }

  // 稳定排序：先按类目权重，再按原路径（保证同输入同输出，便于测试与重放）。
  ops.sort((a, b) => {
    const wa = CATEGORY_ORDER[a.category] ?? 99;
    const wb = CATEGORY_ORDER[b.category] ?? 99;
    if (wa !== wb) return wa - wb;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });

  const byCategory = {};
  for (const op of ops) byCategory[op.category] = (byCategory[op.category] || 0) + 1;
  for (const item of skipped) {
    if (!item.category) continue;
    const key = `${item.category}:skipped`;
    byCategory[key] = (byCategory[key] || 0) + 1;
  }

  return {
    ops,
    skipped,
    counts: {
      total: list.length,
      planned: ops.length,
      skipped: skipped.length,
      byCategory,
    },
  };
}

/**
 * ST 分项回灌的**能力自述**（供 UI / Docs 取同一份真源）。
 * @returns {Readonly<{bulkRestore:false, itemRestore:true, granularity:'category',
 *   excluded:readonly string[]}>}
 */
export function describeStRestoreCapability() {
  const cap = HOST_MATRIX.st;
  return Object.freeze({
    bulkRestore: cap.bulkRestore,
    itemRestore: cap.itemRestore,
    granularity: cap.granularity,
    excluded: cap.excluded,
  });
}

/** 导出给测试与执行层的内部判据（不改变公开契约）。 */
export const __internals = Object.freeze({
  normalizePath,
  classifyEntry,
  dirOf,
  baseOf,
  stemOf,
  CATEGORY_ORDER,
});
