/**
 * 完全扫描与转换动作预测引擎 (Plan Preview)
 * 零拷贝预读 Zip 中央目录，在真正转换前预测每一个文件的归宿与操作。
 */

import { zipIo } from './zip-io.js';
import { detectFromReader, LAYOUTS } from './detect.js';
import { createPtNativeHubReader } from './pt-archive.js';
import { CATEGORIES, CATEGORY_LABELS, categoryOfHubPath, isBackupChatOrSnapshot } from './inspect.js';
import {
  routeSource, targetEntryPath, scanExtensionScopes, TARGETS, parseJsonSafe,
  normalizeGitMode, gitDropReason, GIT_KEEP_PLACEHOLDER, isTtAppPrivateHubPath,
} from './transform.js';
import {
  evaluateDropGates, isShadowedByUserScope, resolveGitEntryDisposition, isCategoryOff,
  GIT_DISPOSITIONS,
} from './entry-planner.js';
import { EXTENSION_MODES, GIT_MODES } from './export-modes.js';
import {
  extensionFolderName,
  extensionRelativePath,
  extractGitBranch,
  extractGitRemoteUrl,
} from './extension-manifest.js';
import { isTavernBuiltinAsset } from './builtin-assets.js';
import { detectSourceEngine, isCarrierEntryName } from './engine-registry.js';
import { ENGINE_META_ENTRY } from './engine-model.js';

const TEXT_DECODER = new TextDecoder();

export const ACTIONS = Object.freeze({
  COPY: 'COPY',             // 原位或同名直通复制
  ROUTE: 'ROUTE',           // 跨平台目录路由映射
  MIGRATE: 'MIGRATE',       // 结构迁移 (如用户级扩展 -> third-party)
  SYNTHESIZE: 'SYNTHESIZE', // 目标平台元数据/清单动态合成
  DROP: 'DROP',             // 依平台规范安全丢弃 (派生缓存/不兼容配置)
  FILTER: 'FILTER',         // 用户手动反选排除
});

/**
 * 动作**语义 token**（不是颜色）。
 *
 * 为什么要有这层：`src/core/` 按项目分层是**纯逻辑层，不得产出呈现层的东西**。
 * 原实现直接在 `ACTION_LABELS` 里写 `color: '#f59e0b'` 等六个色值，UI 层再把它们塞进
 * `style.borderColor`——等于把一整套品牌色板藏在 core 里（2026-09-25 实测发现：
 * 它在宿主酒馆里根本不跟主题，且与 `style.css` 的令牌块构成了**第二套**配色来源）。
 *
 * 现在 core 只给语义 token；具体颜色由**呈现层**解析——呈现层把 token 映射到
 * `style.css` 容器令牌块里的 `--st-action-*` 变量即可。core 不认识颜色，
 * 也不规定呈现层把映射函数放在哪个文件（2026-12-06：旧注释指名了
 * `src/ui/action-colors.js`，而该文件在仓内并不存在，属「文档说有、代码没有」，
 * 已改为不指名具体文件的描述，避免制造第二处断联引用）。
 */
export const ACTION_TOKENS = Object.freeze({
  COPY: 'copy',
  ROUTE: 'route',
  MIGRATE: 'migrate',
  SYNTHESIZE: 'synth',
  DROP: 'drop',
  FILTER: 'filter',
  /** 未知动作：与上面六个**平级**，语义独立，不得借用任何已有 token。 */
  UNKNOWN: 'unknown',
});

/**
 * 未知动作的兜底 token。
 *
 * 2026-12-06 审计（A-2）实证的真实缺陷：此处原本赋 `ACTION_TOKENS.FILTER`，
 * 而注释写的却是「未知动作」。两者语义**完全相反**——
 * - `DROP`   = 平台不消费（用户是受害者）；
 * - `FILTER` = 用户自己反选（用户是决策者）；
 * - 「未知动作」既不是 DROP 也不是 FILTER，用 FILTER 上色会让用户误以为
 *   「这个条目是我自己取消勾选的」，把系统缺陷伪装成用户决策。
 *
 * 现改为独立 `UNKNOWN` token：呈现层可给中性灰，不与任何真实动作混淆。
 */
export const ACTION_TOKEN_FALLBACK = ACTION_TOKENS.UNKNOWN;

export const ACTION_LABELS = Object.freeze({
  [ACTIONS.COPY]: { label: '直通', token: ACTION_TOKENS.COPY, desc: '原样复制到目标包' },
  [ACTIONS.ROUTE]: { label: '路由', token: ACTION_TOKENS.ROUTE, desc: '路径映射至目标布局' },
  [ACTIONS.MIGRATE]: { label: '迁移', token: ACTION_TOKENS.MIGRATE, desc: '适配目标平台的结构迁移' },
  [ACTIONS.SYNTHESIZE]: { label: '合成', token: ACTION_TOKENS.SYNTHESIZE, desc: '由互转引擎全新合成' },
  [ACTIONS.DROP]: { label: '丢弃', token: ACTION_TOKENS.DROP, desc: '不兼容或冗余缓存，安全剔除' },
  [ACTIONS.FILTER]: { label: '排除', token: ACTION_TOKENS.FILTER, desc: '用户手动取消勾选' },
});

// 扩展特殊类目：缓存、备份快照与应用私有
export const SPECIAL_CATEGORIES = Object.freeze({
  CACHE: 'cache',
  BACKUPS: 'backups',
  APP_PRIVATE: 'appPrivate',
});

/**
 * 在「原生处置」阶段生效的闸门子集。
 *
 * `excluded-path` / `selection` 刻意排除：它们是**用户反选**（FILTER），
 * 必须在下方「用户选择状态」阶段处理；在这里判成 DROP 会让反选项在图表里
 * 显示成「平台丢弃」，与用户的真实意图相反。
 */
const NATIVE_DROP_GATES = Object.freeze(new Set([
  'builtin-asset', 'junk-dev', 'backup', 'sanitize-share',
]));

/**
 * 准入闸门 → 预测侧可读理由（文案归表现层：这里只是给队列/图表的一句话）。
 * 与实际产物侧 `transform.js` 报告里的理由保持同义，避免两侧说法打架。
 */
const GATE_REASON = Object.freeze({
  'builtin-asset': '酒馆原生固定资产(默认背景/主题/预设)，已智能剔除',
  'junk-dev': '开发/构建冗余或系统临时文件(安全清洗)',
  'excluded-path': '单项穿透反选排除',
  'backup': '备份聊天记录与快照(默认不包含)',
  'selection': '所属类目未勾选',
  'sanitize-share': '个人脱敏分发排除',
});

export const SPECIAL_LABELS = Object.freeze({
  [SPECIAL_CATEGORIES.CACHE]: '派生缓存 (Thumbnails & Cache)',
  [SPECIAL_CATEGORIES.BACKUPS]: '历史备份与聊天备份 (Backups & Snapshots)',
  [SPECIAL_CATEGORIES.APP_PRIVATE]: '应用私有配置 (App Private)',
});

/**
 * 判断条目细分类目
 * @param {string} hubPath
 * @param {string} kind
 * @returns {string}
 */
export function classifyItemCategory(hubPath, kind, extScope) {
  if (hubPath.startsWith('thumbnails/') || hubPath.startsWith('_cache/') || hubPath.startsWith('_css/') || hubPath.startsWith('_errors/')) {
    return SPECIAL_CATEGORIES.CACHE;
  }
  if (isBackupChatOrSnapshot(hubPath)) {
    return SPECIAL_CATEGORIES.BACKUPS;
  }
  /* 应用私有配置识别（与产物侧 `transform.js` 的 `isTtAppPrivateHubPath`
     保持**单一真源**：预测侧不得自己再写一份前缀表，否则预测说 DROP、
     产物却保留，用户看到的两套结论互相矛盾（2026-12-06 审计 B-2 漂移风险）。

     覆盖：`kind==='tt-app-private'`（由 routeSource 判定，含
     `tauritavern-settings.json` / `user/lan-sync/**` / `_tauritavern/**`）、
     `engine-dump`（L 引擎旁路数据），以及紧邻历史遗留的 `_tauritavern/` 前缀
     兜底（防 routeSource 之外的路径写法漏判）。 */
  if (kind === 'tt-app-private' || kind === 'engine-dump' || isTtAppPrivateHubPath(hubPath)) {
    return SPECIAL_CATEGORIES.APP_PRIVATE;
  }
  // 全局扩展的 hub 已归一为 `extensions/<n>`：类目必须按作用域还原，
  // 否则 `selection.globalExtensions` 失效（与 transform 主循环同源）。
  if (kind === 'extension-pkg' && extScope === 'global') return CATEGORIES.GLOBAL_EXTENSIONS;

  const standardCat = categoryOfHubPath(hubPath);
  return standardCat || 'other';
}

/**
 * 零拷贝深度预检并生成转换预测规划
 * @param {Blob|File|string} source
 * @param {string} target 目标平台 (st|l|tt|pt)
 * @param {object} [options]
 * @param {object} [options.io]
 * @param {Record<string, boolean>} [options.selection]
 * @param {Set<string>} [options.excludedPaths]
 * @param {boolean} [options.includeCache]
 * @param {boolean} [options.includeBackups]
 * @param {boolean} [options.includeAppPrivate]
 * @param {boolean} [options.keepAll]
 * @param {string} [options.filename] 源包文件名（已弃用，布局识别完全基于包内结构，保留参数位以向后兼容）。
 * @returns {Promise<object>}
 */
export async function generatePlan(source, target, {
  io = zipIo,
  selection = {},
  excludedPaths = new Set(),
  includeCache = false,
  includeBackups = false,
  includeAppPrivate = false,
  keepAll = false,
  extensionMode = EXTENSION_MODES.FULL,
  gitMode = GIT_MODES.KEEP,
  keepDevFiles = false,
  pruneBuiltinAssets = false,
  filename = '',
  /**
   * 脱敏分发模式（与 `transform.js` 同名同义）。
   *
   * 预测侧必须接收它：否则 `sanitizeShare: true` 时预测仍显示角色卡「会打包」，
   * 而产物里已被物理剔除 —— 用户会以为转换丢了数据。
   */
  sanitizeShare = false,
} = {}) {
  const resolvedGitMode = normalizeGitMode(gitMode);
  const detector = await io.openReader(source);
  let detection;
  try {
    detection = await detectFromReader(detector, { filename });
  } finally {
    await detector.close();
  }

  const scanner = detection.layout === LAYOUTS.PT_NATIVE
    // PT 原生归档：条目是 PT 内部模块模型，先重建为 hub（ST 摊平）条目再按 ST 视角预测
    // （与 `transform.js` 的 `convert` 同源；报告仍记 `pt-native`）。
    ? await createPtNativeHubReader({ io, sourcePath: source, readBlobs: false })
    : await io.openReader(source);
  const routingLayout = detection.layout === LAYOUTS.PT_NATIVE ? LAYOUTS.ST : detection.layout;

  /* 外层 try/finally（2026-12-05 审计）：`scanner` 在主循环之前就已经打开，
     而「扩展作用域预扫」等同步步骤本身也会抛（源包截断 / 条目名非法）。
     旧实现只在主循环外面包了 try/finally ⇒ 预扫抛错时 scanner 永不关闭，
     重试几次后表现成「内存不足」。释放失败绝不掩盖原始错误（只记录）。 */
  try {

  /**
   * 统一准入裁决的绑定器（把本次 `generatePlan` 的选项固定下来）。
   * 与 `transform.js` 主循环调用**同一个函数**，故两侧判据不可能漂移。
   * @param {{hubPath:string, kind?:string, extScope?:string}} routed
   * @param {string} entryName
   */
  const gateFor = (routed, entryName) => evaluateDropGates({
    routed,
    entryName,
    options: {
      pruneBuiltinAssets,
      keepDevFiles,
      keepAll,
      includeBackups,
      sanitizeShare: sanitizeShare === true,
      excludedPaths,
      selection,
    },
  });

  const rootPrefix = detection.rootPrefix || '';

  // 预扫中央目录（不开数据流）：同名去重与自带插件剥离都需要先知道全包有哪些扩展名。
  // 与 `transform.js` 的 `convert` 同源，保证「预测」与「产物」不会各说各话。
  const { global: globalExtNames, user: userExtFolders, builtin: builtinExtNames } = await scanExtensionScopes({
    io,
    sourcePath: source,
    layout: routingLayout,
    reader: scanner,
    isPtNative: detection.layout === LAYOUTS.PT_NATIVE,
    rootPrefix,
  });

  const categories = {};
  const allCategoryKeys = [
    CATEGORIES.CHARACTERS,
    CATEGORIES.CHATS,
    CATEGORIES.LOREBOOKS,
    CATEGORIES.PRESETS,
    CATEGORIES.SETTINGS,
    CATEGORIES.SECRETS,
    CATEGORIES.ASSETS,
    CATEGORIES.EXTENSIONS,
    CATEGORIES.GLOBAL_EXTENSIONS,
    CATEGORIES.VECTORS,
    SPECIAL_CATEGORIES.BACKUPS,
    SPECIAL_CATEGORIES.CACHE,
    SPECIAL_CATEGORIES.APP_PRIVATE,
  ];

  for (const cat of allCategoryKeys) {
    categories[cat] = {
      label: CATEGORY_LABELS[cat] || SPECIAL_LABELS[cat] || cat,
      count: 0,
      sizeBytes: 0,
      selectedCount: 0,
      selectedSizeBytes: 0,
      items: [],
    };
  }

  const actionStats = {
    [ACTIONS.COPY]: 0,
    [ACTIONS.ROUTE]: 0,
    [ACTIONS.MIGRATE]: 0,
    [ACTIONS.SYNTHESIZE]: 0,
    [ACTIONS.DROP]: 0,
    [ACTIONS.FILTER]: 0,
  };

  let totalSourceFiles = 0;
  let totalSourceBytes = 0;
  let expectedOutputFiles = 0;
  let expectedOutputBytes = 0;

  const synthesizedItems = [];

  // 扩展元数据收集（供「仅导出扩展清单」只读选项使用）。
  // 只解析 manifest.json 与 .git 元数据条目，**不读扩展实体文件**——峰值仍≈最大单条目。
  const extensionManifests = new Map();
  const extensionGitMeta = new Map();
  const extensionSources = new Map();
  // gitMode=minimal 下见过 .git/config 的扩展根(hub 路径)——供预测尾部合成的 .git/objects/.keep。
  const gitRoots = new Set();
  // 源存储引擎探测（Luker 选包后自动切换目标引擎的数据源）。
  const engineNames = [];
  let engineMeta = null;

  /* 主循环不再自建 try/finally：`scanner` 的释放由**外层唯一 finally**负责。
     那样「预扫 / 主循环 / 合成项」任一步抛错都走同一条释放路径，
     不会出现「有的路径关了、有的没关」这种要靠逐处补丁维持的状态。 */
  for await (const entry of scanner.entries()) {
      if (entry.isDirectory) {
        entry.skip();
        continue;
      }
      totalSourceFiles += 1;
      const size = entry.uncompressedSize || 0;
      totalSourceBytes += size;

      const routed = routeSource(entry.fileName, routingLayout, { rootPrefix });
      const category = classifyItemCategory(routed.hubPath, routed.kind, routed.extScope);

      // 0. 扩展元数据解析（与 transform.js 主循环同源的解析规则）。
      // 注意：不 continue——元数据条目仍要参与下方的类目计数与动作预测，
      // 否则会回归（这些条目本来就算在 extensions 类目里）。
      if (isCarrierEntryName(routed.hubPath)) {
        engineNames.push(routed.hubPath);
        if (String(routed.hubPath).split('/').pop() === ENGINE_META_ENTRY) {
          engineMeta = parseJsonSafe(await entry.read()) || engineMeta;
        }
      } else if (routed.kind === 'extension-source') {
        const record = parseJsonSafe(await entry.read());
        if (record) extensionSources.set(routed.source.name, { record });
      } else if (routed.kind === 'extension-pkg') {
        const folder = extensionFolderName(routed.hubPath);
        const relPath = extensionRelativePath(routed.hubPath);
        if (folder && relPath === 'manifest.json' && !extensionManifests.has(folder)) {
          const parsed = parseJsonSafe(await entry.read());
          if (parsed) extensionManifests.set(folder, parsed);
        } else if (folder && relPath.endsWith('.git/config')) {
          const url = extractGitRemoteUrl(TEXT_DECODER.decode(await entry.read()));
          if (url) extensionGitMeta.set(folder, { ...(extensionGitMeta.get(folder) || {}), remoteUrl: url });
          if (resolvedGitMode === GIT_MODES.MINIMAL) gitRoots.add(`extensions/${folder}`);
        } else if (folder && relPath.endsWith('.git/HEAD')) {
          const branch = extractGitBranch(TEXT_DECODER.decode(await entry.read()));
          if (branch) extensionGitMeta.set(folder, { ...(extensionGitMeta.get(folder) || {}), branch });
        }
      }

      /* `.git` 条目处置（唯一真源：`entry-planner.resolveGitEntryDisposition`）。
         顺序语义不可颠倒：**轻量清单模式优先于 gitMode** —— 旧预测侧先判 gitMode，
         导致同一条目在预测里显示「按 git 策略剔除」、在产物里显示「清单模式已记录
         不打包」，队列出现两条互相矛盾的说明。 */
      const gitRelPath = routed.kind === 'extension-pkg' ? extensionRelativePath(routed.hubPath) : '';
      const extFolderForGit = routed.kind === 'extension-pkg' ? extensionFolderName(routed.hubPath) : '';
      const gitDisposition = resolveGitEntryDisposition({
        relPath: gitRelPath,
        gitMode: resolvedGitMode,
        /* 预测侧的「清单模式」判据与产物侧同义：整包清单模式
           （`EXTENSION_MODES.MANIFEST`）下所有扩展都只出清单、不写实体。
           逐扩展清单名单（`extensionManifestNames`）在预测输入里没有携带，
           故此处只认整包模式；这也正是 `.git/**` 会被「清单模式」抢先拦截的场景。 */
        manifestOnly: extensionMode === EXTENSION_MODES.MANIFEST,
      });
      const gitDropByMode = gitDisposition.disposition === GIT_DISPOSITIONS.DROP;
      const gitManifestOnly = gitDisposition.disposition === GIT_DISPOSITIONS.MANIFEST_ONLY;

      let action = ACTIONS.ROUTE;
      let targetPath = null;
      let reason = '';

      // 1. 判断原生处置动作与目标路径
      if (routed.kind === 'drop' || routed.kind === 'builtin-ext') {
        // 宿主自带插件按 DROP 预测：它不进产物（四宿主各有一套自带插件）。
        action = ACTIONS.DROP;
        reason = routed.kind === 'builtin-ext'
          ? '宿主自带插件，目标宿主自有一套（不参与扩展打包）'
          : routed.reason;
      } else if (isShadowedByUserScope({
        routed,
        extFolder: extensionFolderName(routed.hubPath),
        userExtFolders,
      })) {
        // 同名去重：宿主加载语义是「用户级优先」，全局副本不写（与 transform 主循环同源）。
        action = ACTIONS.DROP;
        reason = `同名扩展已有用户级副本，全局副本跳过（宿主同样优先用户级）`;
      } else if (NATIVE_DROP_GATES.has(gateFor(routed, entry.fileName).gate)) {
        /* 通用准入闸门的**原生处置子集**（与 `transform.js` 同源：
           `entry-planner.evaluateDropGates`）。

           ⚠️ 只取「平台策略性剔除」的闸门（固定资产 / 开发垃圾 / 备份 / 脱敏）。
           `excluded-path` 与 `selection` 属**用户反选**，必须落到 FILTER 而不是 DROP：
           二者的 UI 语义完全不同（DROP = 平台不消费，FILTER = 用户不要），
           混用会让「半选态 / 反选」在图表里显示成「平台丢弃」，用户以为包不兼容。 */
        const nativeGate = gateFor(routed, entry.fileName);
        action = ACTIONS.DROP;
        reason = GATE_REASON[nativeGate.gate] || '按准入规则剔除';
      } else if (extensionMode === EXTENSION_MODES.MANIFEST && routed.kind === 'extension-pkg') {
        action = ACTIONS.DROP;
        reason = '轻量清单模式：扩展代码由目标酒馆按清单下载';
      } else if (gitDropByMode) {
        // 置于扩展 MIGRATE 分支之前：strip/minimal 下这些 .git 条目应报「按策略剔除」而非「布局迁移」。
        action = ACTIONS.DROP;
        reason = gitDropReason(resolvedGitMode);
      } else if (routed.kind === 'manifest') {
        if (target === TARGETS.L) {
          action = ACTIONS.SYNTHESIZE;
          targetPath = 'manifest.json';
          reason = '源清单内容已读取，将重新合成为目标清单';
        } else {
          action = ACTIONS.DROP;
          reason = '源 manifest.json 为中间元数据，目标平台重新合成或不需要';
        }
      } else if (routed.kind === 'engine-dump') {
        if (target === TARGETS.L) {
          action = ACTIONS.COPY;
          targetPath = entry.fileName;
          reason = 'Luker 引擎数据原样保留';
        } else {
          action = ACTIONS.DROP;
          reason = 'Luker 数据库引擎私有数据，跨平台已安全丢弃';
        }
      } else if (category === SPECIAL_CATEGORIES.CACHE) {
        if (keepAll || includeCache) {
          targetPath = targetEntryPath(routed.hubPath, target);
          action = targetPath === entry.fileName ? ACTIONS.COPY : ACTIONS.ROUTE;
          reason = '用户勾选保留派生缓存';
        } else {
          action = ACTIONS.DROP;
          reason = '派生缩略图与缓存，目标平台导入后会自动重建';
        }
      } else if (category === SPECIAL_CATEGORIES.BACKUPS) {
        if (includeBackups || keepAll) {
          targetPath = targetEntryPath(routed.hubPath, target);
          action = targetPath === entry.fileName ? ACTIONS.COPY : ACTIONS.ROUTE;
          reason = '备份聊天记录与历史快照';
        } else {
          action = ACTIONS.DROP;
          reason = '备份聊天记录与快照(默认不包含)';
        }
      } else if (category === SPECIAL_CATEGORIES.APP_PRIVATE) {
        /* 与产物侧 `transform.js` 的三层语义**逐条镜像**（2026-12-06 审计 B-2）：
           ① `tauritavern-settings.json` 是跨宿主必须回带的单例设置：任何非 TT
              目标、任何选项组合都强制 ROUTE 到 `_compat/tt/`；
           ② `user/lan-sync/**` 与 `_tauritavern/**`：默认（未勾全保留）同样 ROUTE
              到 `_compat/tt/` 沙箱——这正是旧预测侧会误报 DROP、产物却保留的
              漂移点；`keepAll`/`includeAppPrivate` 时按用户明确意图原位保留；
           ③ TT 目标一律原位。 */
        const isSingletonAppSettings = routed.hubPath === 'tauritavern-settings.json';
        const wantsInPlace = (keepAll || includeAppPrivate) && !isSingletonAppSettings;
        if (target !== TARGETS.TT && !wantsInPlace && isTtAppPrivateHubPath(routed.hubPath)) {
          targetPath = targetEntryPath(routed.hubPath, target);
          action = ACTIONS.ROUTE;
          reason = 'TT 应用私有内容跨宿主回带至 _compat/tt/ 沙箱';
        } else if (target === TARGETS.TT || wantsInPlace) {
          targetPath = target === TARGETS.TT ? entry.fileName : routed.hubPath;
          action = targetPath === entry.fileName ? ACTIONS.COPY : ACTIONS.ROUTE;
          reason = '应用级私有配置';
        } else {
          action = ACTIONS.DROP;
          reason = '应用级私有配置，目标平台不消费';
        }
      } else if (routed.kind === 'extension-pkg' && (target === TARGETS.TT || target === TARGETS.PT)) {
        targetPath = targetEntryPath(routed.hubPath, target, routed.extScope);
        action = ACTIONS.MIGRATE;
        reason = target === TARGETS.PT
          ? '适配 PT 平台 third-party 扩展目录布局'
          : (routed.extScope === 'global'
            ? '适配 TT 全局扩展目录 (data/extensions/third-party/)'
            : '适配 TT 用户级扩展目录 (data/default-user/extensions/)');
      } else if (routed.kind === 'extension-pkg' && (target === TARGETS.ST || target === TARGETS.L)
        && routed.extScope === 'global') {
        targetPath = targetEntryPath(routed.hubPath, target, routed.extScope);
        action = ACTIONS.MIGRATE;
        reason = '消除错误的 third-party 嵌套，自动平铺为目标平台规范布局';
      } else {
        targetPath = targetEntryPath(routed.hubPath, target, routed.extScope);
        action = targetPath === entry.fileName ? ACTIONS.COPY : ACTIONS.ROUTE;
      }

      // 2. 判定用户选择状态（类目级 + 单文件穿透级）
      let isSelected = true;
      let effectiveAction = action;

      if (action === ACTIONS.DROP) {
        isSelected = false;
      } else {
        /* 类目勾选判定必须走共享函数：`worlds` / `avatars` 是历史别名，
           旧预测侧不识别它们 ⇒ 用户按别名关掉世界书时预测显示「会打包」，
           与产物不符（被误认为丢数据）。`sanitizeShare` 同理必须参与预测。 */
        const isCategoryDeselected = isCategoryOff(selection, category);
        const selectionGate = gateFor(routed, entry.fileName);

        if (isCategoryDeselected) {
          isSelected = false;
          effectiveAction = ACTIONS.FILTER;
          reason = '所属类目未勾选';
        } else if (selectionGate.drop && selectionGate.gate === 'excluded-path') {
          isSelected = false;
          effectiveAction = ACTIONS.FILTER;
          reason = '单项穿透反选排除';
        } else if (selectionGate.drop && selectionGate.gate === 'sanitize-share') {
          isSelected = false;
          effectiveAction = ACTIONS.FILTER;
          reason = `个人脱敏分发排除：${selectionGate.reason}`;
        }
      }

      actionStats[effectiveAction] = (actionStats[effectiveAction] || 0) + 1;

      if (isSelected) {
        expectedOutputFiles += 1;
        expectedOutputBytes += size;
      }

      const planItem = {
        sourcePath: entry.fileName,
        hubPath: routed.hubPath,
        targetPath,
        category,
        sizeBytes: size,
        action: effectiveAction,
        rawAction: action,
        reason,
        selected: isSelected,
        // 扩展作用域：'user' | 'global' | 'builtin'；非扩展条目为 undefined。
        // UI 侧据此标注「宿主自带」与「被用户级覆盖的全局副本」。
        extScope: routed.extScope,
        extName: routed.extName,
      };

      if (!categories[category]) {
        categories[category] = {
          label: category,
          count: 0,
          sizeBytes: 0,
          selectedCount: 0,
          selectedSizeBytes: 0,
          items: [],
        };
      }

      categories[category].count += 1;
      categories[category].sizeBytes += size;
      if (isSelected) {
        categories[category].selectedCount += 1;
        categories[category].selectedSizeBytes += size;
      }
      categories[category].items.push(planItem);

      entry.skip();
  }

  // 3. 目标平台合成项预测
  /* 2026-11-18 预测漂移修复（与 transform.emitSynthesized 逐条对齐）：
     - ST 实际产出 _convert/INSTALL.md + _convert/meta.json（旧预测的 README-ST.txt 产物中不存在）；
     - 补 _convert/extensions-manifest.json（st|l + 有扩展 + FULL/MANIFEST 模式，transform:1276）；
     - 补 extensions-index.json（st|l + MANIFEST 模式且存在可安装清单条目，transform:1263；
       残差：全部扩展都不可安装时 transform 不产出——预测宁多勿缺，UI 上是「预计将生成」提示）；
     - 已知残余：PT/TT 的 data/_tauritavern/extension-sources/** 依赖每个扩展的 homePage
       （transform.buildExtensionSources），plan-preview 拿不到该数据，暂不预测、如实注释。 */
  const extFolderNames = [...new Set([...globalExtNames, ...userExtFolders])]
    .filter((n) => !builtinExtNames.has(n));
  const extSelected = !selection || selection.extensions !== false;
  if (target === TARGETS.L) {
    synthesizedItems.push({
      targetPath: 'manifest.json',
      action: ACTIONS.SYNTHESIZE,
      reason: '生成 Luker 规范清单 (含 schemaVersion 与 selection 状态)',
      estimatedSizeBytes: 256,
    });
    expectedOutputFiles += 1;
    expectedOutputBytes += 256;
    actionStats[ACTIONS.SYNTHESIZE] += 1;
  }
  if (target === TARGETS.ST) {
    synthesizedItems.push({
      targetPath: '_convert/INSTALL.md',
      action: ACTIONS.SYNTHESIZE,
      reason: '生成 SillyTavern 手动导入说明',
      estimatedSizeBytes: 242,
    });
    expectedOutputFiles += 1;
    expectedOutputBytes += 242;
    actionStats[ACTIONS.SYNTHESIZE] += 1;
    synthesizedItems.push({
      targetPath: '_convert/meta.json',
      action: ACTIONS.SYNTHESIZE,
      reason: '生成 _convert 目录元信息（仅供人工核对）',
      estimatedSizeBytes: 130,
    });
    expectedOutputFiles += 1;
    expectedOutputBytes += 130;
    actionStats[ACTIONS.SYNTHESIZE] += 1;
  }
  const shouldEmitExtManifest = (target === TARGETS.ST || target === TARGETS.L)
    && extFolderNames.length > 0
    && extSelected
    && (extensionMode === EXTENSION_MODES.MANIFEST || extensionMode === EXTENSION_MODES.FULL);
  if (shouldEmitExtManifest) {
    synthesizedItems.push({
      targetPath: '_convert/extensions-manifest.json',
      action: ACTIONS.SYNTHESIZE,
      reason: '生成转换器私有扩展清单（供宿主插件恢复时引导安装/更新）',
      estimatedSizeBytes: 640,
    });
    expectedOutputFiles += 1;
    expectedOutputBytes += 640;
    actionStats[ACTIONS.SYNTHESIZE] += 1;
    if (extensionMode === EXTENSION_MODES.MANIFEST) {
      synthesizedItems.push({
        targetPath: 'extensions-index.json',
        action: ACTIONS.SYNTHESIZE,
        reason: '生成官方 Content Downloader 索引（仅清单条目可安装）',
        estimatedSizeBytes: 1024,
      });
      expectedOutputFiles += 1;
      expectedOutputBytes += 1024;
      actionStats[ACTIONS.SYNTHESIZE] += 1;
    }
  }

  // gitMode=minimal：为每个实际打包的 Git 扩展预测一个占位文件合成项（与 transform 的产出对齐）。
  // 类目未勾选时不预测——transform 侧在 selection 过滤处就 continue 了，不会登记合成目标。
  if (resolvedGitMode === GIT_MODES.MINIMAL
    && extensionMode !== EXTENSION_MODES.MANIFEST
    && (!selection || selection.extensions !== false)) {
    for (const root of [...gitRoots].sort()) {
      const rootName = root.slice('extensions/'.length);
      const rootScope = (globalExtNames.has(rootName) && !userExtFolders.has(rootName)) ? 'global' : 'user';
      synthesizedItems.push({
        targetPath: `${targetEntryPath(root, target, rootScope)}/.git/objects/.keep`,
        action: ACTIONS.SYNTHESIZE,
        reason: 'gitMode=minimal：合成占位文件，保证 .git/objects 目录在解压后存在',
        estimatedSizeBytes: GIT_KEEP_PLACEHOLDER.length,
      });
      expectedOutputFiles += 1;
      expectedOutputBytes += GIT_KEEP_PLACEHOLDER.length;
      actionStats[ACTIONS.SYNTHESIZE] += 1;
    }
  }

  return {
    sourceLayout: detection.layout,
    targetLayout: target,
    totalSourceFiles,
    totalSourceBytes,
    expectedOutputFiles,
    expectedOutputBytes,
    categories,
    synthesizedItems,
    actionStats,
    // 扩展作用域诊断：UI 顶部汇总条与行内修复指引的唯一数据源
    // （同名列表 = 全局与用户级都存在；builtin = 被剥离的宿主自带插件）
    extensionScopes: {
      user: [...userExtFolders].sort(),
      global: [...globalExtNames].sort(),
      builtin: [...builtinExtNames].sort(),
      shadowed: [...globalExtNames].filter((name) => userExtFolders.has(name)).sort(),
    },
    /** 源存储引擎探测（Luker 选包后自动切到宿主引擎；读不到时 kind 为空串）。 */
    sourceEngine: detectSourceEngine({ names: engineNames, meta: engineMeta }),
    // 扩展元数据（供「仅导出扩展清单」只读选项复用，避免二次解析）
    extensions: [...new Set([
      ...extensionManifests.keys(),
      ...extensionSources.keys(),
      ...extensionGitMeta.keys(),
    ])].sort().map((name) => ({
      name,
      manifest: extensionManifests.get(name) || {},
      gitMeta: extensionGitMeta.get(name) || {},
      sourceRecord: extensionSources.get(name)?.record || {},
    })),
  };
  } finally {
    /* 唯一释放出口（覆盖预扫 / 主循环 / 合成项全部路径）。
       关闭失败**只记录、不上抛**：它不得掩盖真正的失败原因 ——
       诊断要能回答「为什么转换失败」，而不是「关闭时也出了个错」。 */
    try { await scanner.close(); } catch { /* 关闭失败不得掩盖原始错误 */ }
  }
}
