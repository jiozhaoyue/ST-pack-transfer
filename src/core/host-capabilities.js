/**
 * 宿主能力显式声明表（通用化，禁止按平台名推导）
 *
 * 本文件有**两张表**，职责不同，不得合并：
 *
 * 1. `HOST_CAPABILITIES`（历史表，保持兼容）——`assetList` / `accountWindow` /
 *    `storagePage` / `serverTransfer` 四项的服务端能力三态声明：
 *    - `true`   = 已确认具备；
 *    - `false`  = 已确认不具备（不发起探测、不产生 404 噪音）；
 *    - 未列出    = 未取证 → 探测一次（fail-open），失败再如实降级。
 *    查询入口 `capabilityState(kind, platform)` 返回 `{ supported, known }`。
 *
 * 2. `HOST_MATRIX`（v1.0.0 冻结契约，PLAN §1.2）——**恢复能力矩阵**，按宿主申报
 *    `{ bulkRestore, itemRestore, granularity, backupSelection, accountWindow,
 *       storagePage, serverTransfer, userFiles, storageEngines,
 *       nativeExportTrigger, nativeBusyProbe, excluded }`。
 *    查询入口 `getHostCapabilities(platform)` 返回逐字段完整对象。
 *
 * 为什么要拆两张表（2026-12-06 审计实证）：
 * 历史表只覆盖四项「插件能否探测到某个宿主 UI / 服务端能力」，从没有任何字段
 * 表达「恢复」。恢复能力被迫在 `src/ui/host-bridge.js` 里按平台名二元推导
 * （ST / TT / PT 一律 `supported:false`），于是 ST 真实存在的分项写入端点被整体
 * 否定，README / i18n / Docs 三处口径互相打架。D-22 要求三态分级
 * （`bulkRestore` / `itemRestore` / `granularity`）且**同一份真源**，故新增
 * `HOST_MATRIX` 作为恢复能力的唯一声明处；历史四项从新表逐字段派生，避免同一
 * 事实写两遍（G-25 单一真源）。
 *
 * 事实来源（只读审计，逐条带锚点）：ST 1.19.1 **无**整包恢复端点
 * （`/api/users/restore`、`/api/users/restore-backup` 全仓不存在），但存在覆盖
 * 10 类数据的**当前用户命名空间内**分项写入端点，普通用户即可调用。PT 原生归档
 * 只有 import / export 面板；TT 只能走原生迁移；Luker 有 `/api/users/restore`。
 *
 * 新增宿主或能力时**只改这里**，不在 `host-bridge.js` 里散落
 * `platform === 'luker'`。
 */

/**
 * 宿主显示名 —— **唯一真源**（2026-12-08 去重归一）。
 *
 * 存在原因：`index.js` 有一份 `HOST_LABEL`、`export-queue.js` 与 `workbench-view.js`
 * 各有自己的宿主名表，三处拼写不一致时（`Luker` vs `luker`）文件名与界面徽标会对不上。
 * 键覆盖**布局码与平台码两套**（`l` 是宿主 `luker` 的布局码），调用方不需要先归一。
 *
 * 新增宿主时只改这里；UI 一律经 `getHostLabel()` 取值，禁止再写本地表。
 */
export const HOST_LABELS = Object.freeze({
  st: 'SillyTavern',
  luker: 'Luker',
  l: 'Luker',
  pl: 'PureLuker',
  tt: 'TauriTavern',
  pt: 'PureTavern',
});

/**
 * 取宿主显示名；未知宿主返回空串（**不猜、不回退成别的宿主名**）。
 * 调用方需要兜底文案时自行给默认值（如 i18n 的 `host.fallback`），
 * 这样「未知」与「某个具体宿主」在界面上永远可区分。
 * @param {unknown} platform
 * @returns {string}
 */
export function getHostLabel(platform) {
  const key = String(platform ?? '').toLowerCase();
  return HOST_LABELS[key] || '';
}

/** 恢复粒度枚举（D-22：禁止二元「支持 / 不支持」）。 */
export const RESTORE_GRANULARITY = Object.freeze({  /** 整个 zip 一次交付给服务端，服务端自己解包落盘。 */
  PACKAGE: 'package',
  /** 端点接受任意单文件写入（包内任意路径都能落）。 */
  FILE: 'file',
  /** 端点按**类目**分派，一条目一调用，路径由端点语义决定。 */
  CATEGORY: 'category',
  /** 无任何编程写入端点。 */
  NONE: 'none',
});

/** 备份选择能力枚举（`backupSelection`）。 */
export const BACKUP_SELECTION = Object.freeze({
  /** 宿主原生备份端点接受类目 / 文件选择，可透传勾选。 */
  SELECTIVE: 'selective',
  /** 宿主只能全量导出，插件侧自行过滤。 */
  FULL_ONLY: 'full-only',
  /** 无原生备份端点。 */
  NONE: 'none',
});

/** 未取证宿主的保守默认（fail-closed：不猜能力，一律按不可恢复处理）。 */
function unknownHostCapabilities(platform) {
  return Object.freeze({
    platform: String(platform ?? ''),
    known: false,
    bulkRestore: false,
    itemRestore: false,
    granularity: RESTORE_GRANULARITY.NONE,
    backupSelection: BACKUP_SELECTION.NONE,
    accountWindow: false,
    storagePage: false,
    serverTransfer: false,
    userFiles: Object.freeze([]),
    storageEngines: Object.freeze([]),
    nativeExportTrigger: false,
    nativeBusyProbe: false,
    excluded: Object.freeze([]),
  });
}

/**
 * 恢复 / 备份能力矩阵（PLAN §1.2 冻结契约）。
 *
 * 字段语义：
 * - `bulkRestore`：是否提供整包恢复端点（一次 POST 交付整个 zip）。
 * - `itemRestore`：是否提供分项写入端点（逐类目 / 逐文件调用）。
 * - `granularity`：`RESTORE_GRANULARITY` 之一；`none` 表示无编程写入端点。
 * - `backupSelection`：原生备份是否支持透传选择。
 * - `accountWindow` / `storagePage`：是否自绘账户窗口 / 图形化存储页。
 * - `serverTransfer`：是否支持服务端直传（本插件禁止后台插件，恒 false）。
 * - `userFiles`：可经分项端点写回的**用户目录**前缀（不含派生缓存）。
 * - `storageEngines`：宿主支持的后端存储引擎。
 * - `nativeExportTrigger`：是否有「让宿主自己导出」的原生触发路径。
 * - `nativeBusyProbe`：是否可探测宿主正在写盘（恢复前互斥）。
 * - `excluded`：明确**不可**恢复的类目前缀（必须在 UI / Docs 显式告知）。
 *
 * 与离线同构真源 `src/shared/kb/hosts.json` 的关系（单一真源，2026-12-06 对齐）：
 * KB 里同一字段名为 `excludedCategories`，值与这里逐条一致；`KB_HOSTS` 由
 * `tooling/kb-codegen.mjs` 生成。为免同一事实两处维护，本模块额外导出
 * `KB_FIELD_ALIASES` 与 `toKbHostEntry()`，供 `test/st-restore-plan.test.js`
 * 断言「HOST_MATRIX 与 KB 逐字段相等」；任何一侧先改都会被测试立刻抓住。
 */
export const HOST_MATRIX = Object.freeze({
  /**
   * SillyTavern：无整包端点，但有分项写入端点（普通用户可用，限自己目录）。
   * `settings.json` 是整文件覆盖 ⇒ 回灌必须先 GET、再深合并、再 PUT
   * （见 `st-restore-plan.js`）。
   */
  st: Object.freeze({
    platform: 'st',
    known: true,
    bulkRestore: false,
    itemRestore: true,
    granularity: RESTORE_GRANULARITY.CATEGORY,
    backupSelection: BACKUP_SELECTION.FULL_ONLY,
    accountWindow: false,
    storagePage: false,
    serverTransfer: false,
    userFiles: Object.freeze([
      'characters/',
      'chats/',
      'group chats/',
      'groups/',
      'worlds/',
      'OpenAI Settings/',
      'NovelAI Settings/',
      'KoboldAI Settings/',
      'TextGen Settings/',
      'instruct/',
      'context/',
      'sysprompt/',
      'reasoning/',
      'themes/',
      'movingUI/',
      'QuickReplies/',
      'backgrounds/',
      'User Avatars/',
      'user/images/',
      'settings.json',
      'secrets.json',
    ]),
    storageEngines: Object.freeze(['jsonl']),
    nativeExportTrigger: false,
    nativeBusyProbe: false,
    /** 附件无字节上传端点；扩展只能按 Git URL 重装；派生缓存导入后自动重建。 */
    excluded: Object.freeze([
      'assets/',
      'user/files/',
      'thumbnails/',
      'vectors/',
      'extensions/',
      'public/scripts/extensions/',
      'backups/',
    ]),
  }),

  /** Luker：整包恢复（含分片），服务端解包落盘，任意包内路径都能落。 */
  luker: Object.freeze({
    platform: 'luker',
    known: true,
    bulkRestore: true,
    itemRestore: true,
    granularity: RESTORE_GRANULARITY.FILE,
    backupSelection: BACKUP_SELECTION.SELECTIVE,
    accountWindow: true,
    storagePage: true,
    serverTransfer: false,
    userFiles: Object.freeze(['*']),
    storageEngines: Object.freeze(['jsonl', 'sqlite', 'postgres']),
    nativeExportTrigger: true,
    nativeBusyProbe: true,
    excluded: Object.freeze([]),
  }),

  /** PureLuker：浏览器内直跑原版 Luker Express 后端 + IndexedDB VFS，具备 Luker 级全量与分项能力。 */
  pl: Object.freeze({
    platform: 'pl',
    known: true,
    bulkRestore: true,
    itemRestore: true,
    granularity: RESTORE_GRANULARITY.FILE,
    backupSelection: BACKUP_SELECTION.SELECTIVE,
    accountWindow: true,
    storagePage: true,
    serverTransfer: false,
    userFiles: Object.freeze(['*']),
    storageEngines: Object.freeze(['jsonl']),
    nativeExportTrigger: true,
    nativeBusyProbe: true,
    excluded: Object.freeze([]),
  }),

  /** TauriTavern：桌面 WebView2 应用，只能走原生迁移，无 HTTP 写入端点。 */
  tt: Object.freeze({
    platform: 'tt',
    known: true,
    bulkRestore: false,
    itemRestore: false,
    granularity: RESTORE_GRANULARITY.NONE,
    backupSelection: BACKUP_SELECTION.NONE,
    accountWindow: false,
    storagePage: false,
    serverTransfer: false,
    userFiles: Object.freeze([]),
    storageEngines: Object.freeze(['jsonl']),
    nativeExportTrigger: false,
    nativeBusyProbe: false,
    excluded: Object.freeze(['*']),
  }),

  /** PureTavern：原生归档是内部模块模型，只能走数据管理面板，无写入端点。 */
  pt: Object.freeze({
    platform: 'pt',
    known: true,
    bulkRestore: false,
    itemRestore: false,
    granularity: RESTORE_GRANULARITY.NONE,
    backupSelection: BACKUP_SELECTION.NONE,
    accountWindow: false,
    storagePage: false,
    serverTransfer: false,
    userFiles: Object.freeze([]),
    storageEngines: Object.freeze(['sqlite']),
    nativeExportTrigger: false,
    nativeBusyProbe: false,
    excluded: Object.freeze(['*']),
  }),
});

/** 平台码归一：`l` / `luker` 同义；大小写与首尾空白不敏感。 */
function normalizePlatform(platform) {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key) return '';
  if (key === 'l') return 'luker';
  return key;
}

/**
 * 取宿主恢复能力（PLAN §1.2 冻结入口）。
 *
 * 契约：
 * - 已知宿主返回完整字段对象，`known:true`；
 * - `standalone` / 空串 / 未知平台返回**保守默认**（全 false、
 *   `granularity:'none'`），`known:false`，绝不猜能力（fail-closed，避免把
 *   未知宿主当成可写目标）。
 *
 * @param {'st'|'l'|'luker'|'tt'|'pt'|string} platform 宿主平台码
 * @returns {Readonly<{platform:string, known:boolean, bulkRestore:boolean,
 *   itemRestore:boolean, granularity:string, backupSelection:string,
 *   accountWindow:boolean, storagePage:boolean, serverTransfer:boolean,
 *   userFiles:readonly string[], storageEngines:readonly string[],
 *   nativeExportTrigger:boolean, nativeBusyProbe:boolean,
 *   excluded:readonly string[]}>}
 */
export function getHostCapabilities(platform) {
  const key = normalizePlatform(platform);
  const declared = Object.prototype.hasOwnProperty.call(HOST_MATRIX, key) ? HOST_MATRIX[key] : null;
  if (!declared) return unknownHostCapabilities(key || platform);
  return declared;
}

/**
 * 宿主能否**整包**恢复（UI 门禁与文案分级的唯一判据）。
 * @param {string} platform
 * @returns {boolean}
 */
export function canBulkRestore(platform) {
  return getHostCapabilities(platform).bulkRestore === true;
}

/**
 * 宿主能否**分项**回灌（ST 路径的唯一判据）。
 * @param {string} platform
 * @returns {boolean}
 */
export function canItemRestore(platform) {
  return getHostCapabilities(platform).itemRestore === true;
}

/* ── 与离线同构真源 `src/shared/kb/hosts.json` 的字段对齐 ── */

/**
 * 本模块字段 → KB（`KB_HOSTS`）字段名的别名表。
 *
 * 目前只有一处命名差异：`excluded` ↔ `excludedCategories`（值与语义完全相同）。
 * 保留本模块的短名是因为它在 core 语义里就是「被排除的类目前缀」；用别名表
 * 而不是改 KB 的冻结字段名，避免动 `hosts.json` 的 schema 与已生成的
 * `generated.js`（那属于 KB 契约的写入方）。
 */
export const KB_FIELD_ALIASES = Object.freeze({
  excluded: 'excludedCategories',
});

/**
 * 转成 KB（`KB_HOSTS[platform]`）形状的条目，便于一致性断言与 Docs 复用。
 *
 * @param {string} platform
 * @returns {object|null} 未知平台返回 null（不伪造）
 */
export function toKbHostEntry(platform) {
  const cap = getHostCapabilities(platform);
  if (!cap.known) return null;
  const out = {};
  for (const [key, value] of Object.entries(cap)) {
    if (key === 'known') continue; // KB 不记「是否已取证」，它只收已取证宿主
    const kbKey = KB_FIELD_ALIASES[key] || key;
    out[kbKey] = value;
  }
  return out;
}

/* ── 历史四能力表（保持向后兼容；从 HOST_MATRIX 派生，避免双份事实） ── */

/**
 * @deprecated v1.0.0 起恢复 / 备份能力以 `HOST_MATRIX` 为准；本表只保留
 * `assetList` 等四项探测声明，供 `host-bridge.js` / `issue-report.js` 使用。
 */
export const HOST_CAPABILITIES = Object.freeze({
  /** `/api/extensions/discover` + 静态 manifest */
  assetList: Object.freeze({ st: true, luker: true, pl: true, pt: false }),
  /** 2.9+ 自绘账户窗口 */
  accountWindow: Object.freeze({
    st: HOST_MATRIX.st.accountWindow,
    luker: HOST_MATRIX.luker.accountWindow,
    pl: HOST_MATRIX.pl.accountWindow,
    tt: HOST_MATRIX.tt.accountWindow,
    pt: HOST_MATRIX.pt.accountWindow,
  }),
  /** 账户窗口内的图形化存储页 */
  storagePage: Object.freeze({
    st: HOST_MATRIX.st.storagePage,
    luker: HOST_MATRIX.luker.storagePage,
    pl: HOST_MATRIX.pl.storagePage,
    tt: HOST_MATRIX.tt.storagePage,
    pt: HOST_MATRIX.pt.storagePage,
  }),
  /** 服务端直传（本插件禁止后台插件，故全部 false） */
  serverTransfer: Object.freeze({
    st: HOST_MATRIX.st.serverTransfer,
    luker: HOST_MATRIX.luker.serverTransfer,
    pl: HOST_MATRIX.pl.serverTransfer,
    tt: HOST_MATRIX.tt.serverTransfer,
    pt: HOST_MATRIX.pt.serverTransfer,
  }),
});

/**
 * @param {'assetList'|'accountWindow'|'storagePage'|'serverTransfer'} kind
 * @param {string} platform
 * @returns {{supported:boolean, known:boolean}}
 */
export function capabilityState(kind, platform) {
  const table = HOST_CAPABILITIES[kind];
  if (!table || !platform) return { supported: false, known: false };
  if (platform === 'standalone') return { supported: false, known: true };
  const declared = table[platform];
  return { supported: declared === true, known: declared !== undefined };
}
