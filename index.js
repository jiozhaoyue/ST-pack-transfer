/**
 * 数据包转运 · 控制器（2026-10-27 全面重写）
 *
 * 界面：`src/ui/workbench-view.js` = UI 定稿 demo 的原样搬运。
 * 本文件只做三件事：宿主探测、包仓库读写、把真实动作接到视图的 `actions`。
 */

import { runConversionTask, runPlanTask } from './src/core/worker-client.js';
import { logger, shouldCaptureGlobalError, shouldCaptureGlobalRejection } from './src/core/logger.js';
import { zipIo, readZipEntryManifest } from './src/core/zip-io.js';
import { inspectPackage } from './src/core/inspect.js';
import { splitArchiveEntries } from './src/core/splitter.js';
import { canRestoreLayout, needsSameFamilyConfirmation, NEED_CONVERT_REASON } from './src/core/restore-compat.js';
import { ACTIONS, generatePlan } from './src/core/plan-preview.js';
import { buildStRestorePlan } from './src/core/st-restore-plan.js';
import {
  DEFAULT_DROP_PREFIXES, PROTECTED_PREFIXES, normalizeBackupPlan, isPlanDue, resolveDropPrefixes,
} from './src/core/backup-plans.js';
import { mergeConvertedBlobs } from './src/core/merge-packages.js';
import {
  ORIGINS, isStorageSupported, saveFile, getFile, deleteFile, listStoredFiles, clearStoredFiles,
  updateFileLayout, listBackupPlans, saveBackupPlan,
} from './src/storage/db.js';
import { buildChartTree, fmtMB, splitLimitOf } from './src/core/chart-model.js';
import { DEFAULT_FILENAME_TEMPLATE, TARGET_PLATFORMS, resolveFilename, namedBlob } from './src/core/naming.js';
import { targetCodeByName } from './src/data/target-platforms.js';
import { decodeUtf8 } from './src/core/codec-utils.js';
import { trustedStaticMarkup, escapeHtml } from './src/ui/escape.js';
import { getWorkbenchHtml } from './src/ui/workbench-template.js';
import { createWorkbenchView, destroyViewObservers } from './src/ui/workbench-view.js';
// Vue 模块（mount.js / store.js）改消费点动态 import：
// 宿主页面无 import map，顶层静态解析裸 "vue" 会令 index.js 整体加载失败，扩展行注入按钮全挂。
// 独立 Web 由 vite 打包 vue，动态 import 正常加载，InspectModal 功能不变。
import {
  detectHost, hostLayoutCode, fetchHostBackup, FULL_SELECTION,
  restoreToHost, restoreToLuker, restoreStItemsToHost, hostRestoreCapability, hostRestoreMatrix,
  isRestoreInFlight,
  detectDeltaArchive, incrementalMergeArchives,
  confirmDialog, alertDialog, mountExtensionRowButton, closeHostExtensionSurface,
  mountNativeBackupButton, mountLukerBackupManagerButton, mountPtDataManagementButton,
  mountTtDataMigrationButton,
  openNativeBackupUi, readNativeBackupSelection, readPtExportOptions, hostToast, fetchPtBackup,
  isNativeExportBusy, closeNativeBackupUi, watchNativeExportStart,
  uploadUserFile, userFilesSupported, sanitizeUserFileName, verifyUserFiles, deleteUserFile,
  readHostStorageQuota,
  fetchHostStorageInspect, hostStorageInspectCapability, listHostExtensions,
  installExtensionBatch, deleteExtensionViaHost, moveExtensionViaHost,
  readHostIdentity, listServerPlugins, readHostExtensionGit,
  serverPluginUpdate, serverPluginDelete, serverPluginInstallDeps, serverPluginInstall,
  updateExtensionViaHost, setExtensionManifestSink,
  opfsTmpHandle, opfsHandleToFile, opfsTmpCleanup,
  stopHostDomWatch,
} from './src/ui/host-bridge.js';
import { packPrivateContainer } from './src/core/private-container.js';
import { prunePackageExtensions } from './src/core/ext-prune.js';
import { parseRepoUrl, scrubUrlCredentials } from './src/core/git-url.js';
import { compareVersions } from './src/core/git-site.js';
import { createGitRemote } from './src/ui/git-remote.js';
import { downloadRepoFiles } from './src/core/repo-files.js';
import {
  classifyRepoFiles, buildInjectionEntries, extensionDirName, injectionRoot,
} from './src/core/ext-install-web.js';
import { detectLayout } from './src/core/detect.js';
import { augmentZip } from './src/core/zip-augment.js';
import { findAccountFor } from './src/core/git-accounts.js';
import { installGitFetchInterceptor } from './src/core/git-fetch-interceptor.js';
import { sanitizeEngineDumpForRestore } from './src/core/engine-sanitize.js';
import { loadPrivateFiles, addPrivateFile, removePrivateFile } from './src/ui/private-files-store.js';
import { ORIGIN_ZONE, zoneOfOrigin, copyBackRecord } from './src/core/zone-model.js';
import { exportLibraryToPack, importRestoredChatsIntoLibrary } from './src/ui/chat-store-inject.js';
import { mountLanTransferPanel } from './src/ui/lan-transfer-panel.js';
import { createBrowserStorageProvider } from './src/ui/storage-inspector-browser.js';
import { qr } from './src/ui/qr.js';
import { buildSettingsHtml, readSettings, applyWebTheme, readGithubToken, writeGithubToken, renderMarkdownSafe, normalizeIssueLogParams, ISSUE_LEVEL_TO_REPORT, disposeSettingsPanel, setIssueModalApi } from './src/ui/settings-panel.js';
import { collectReportEnv, buildReportMarkdown, previewRedacted, submitToGitHub, issuePrereqsMet, issuePrereqsMissing, issueCoordsSnapshotSync } from './src/ui/issue-report.js';
import { buildPluginData, applyPluginData, isPluginData, downloadPluginData } from './src/ui/plugin-data.js';
import { loadSettings, saveSettings } from './src/ui/settings-store.js';
import { applyI18n } from './src/i18n/dom.js';
import { getLocale, onLocaleChange, setLocale, t } from './src/i18n/index.js';
import { probeChatStore } from './src/ui/chat-store-bridge.js';
import { mountDebugProbe } from './src/app/task-runtime.js';
import { createConversionRunner, readPausedMarker, clearPausedMarker } from './src/app/conversion-runner.js';
import {
  classifyTaskError, inspectSplitCompleteness, formatQueueErrorText, isAbortError, TASK_STAGES,
} from './src/core/task-diagnostics.js';
import { generateDeltaArchive } from './src/core/delta.js';
import { beginHostPull, beginNativePull } from './src/app/pull-entry.js';
import { createBackupPlanRunner } from './src/app/backup-plan-runner.js';
import { createAutoUpdateScheduler } from './src/app/auto-update-scheduler.js';
import { buildAssetList, summarizeExtensions } from './src/core/asset-list.js';
import { deriveExtensionEntry, normalizeManifestEntries } from './src/core/extension-manifest.js';
import { readGitHistoryFromEntries } from './src/core/git-local.js';
import { objectKey } from './src/core/s3-client.js';
import { createTransferTarget } from './src/core/transfer-target.js';
import { createTransferRunner } from './src/app/transfer-runner.js';
import { uploadBackupSet, updateSetRegistry } from './src/app/backup-set-runner.js';
import { openEntrySession, safeSegment, timestampName, isDeltaArchiveName } from './src/core/backup-set.js';
import { pruneFullSnapshots } from './src/core/transfer-prune.js';
import { ExportQueue, triggerBlobDownload } from './src/ui/export-queue.js';
import { APP_COMMIT, APP_VERSION, APP_VERSION_KIND } from './src/core/app-version.js';
import {
  fetchCloudCommits, fetchCloudReleases, fullChangelog, markSeenVersion, paginateChangelog, readSeenVersion, recentChangelog, shouldShowChangelog,
} from './src/core/changelog.js';
import {
  evaluateWhatsNew,
  markSeenIdentity,
  readSeenIdentity,
  resolveBundledChangelog,
} from './src/core/whats-new.js';
import { showWhatsNewModal } from './src/ui/whats-new-modal.js';
import {
  createPeerHub,
  readOrCreateLocalDeviceIdentity,
} from './src/core/lan-peer-hub.js';
/* 更新中心纯逻辑（移植自 Luker update-center.js / semver.js，来源见 THIRD-PARTY-NOTICES.md）。 */
import {
  UPDATE_RINGS, CLOUD_COMPARE_LIMIT, compareCommits, describeUpdateStatus, evaluateRingUpdate, footerLinkMeta,
  formatCompareSummary, headerDescriptor, normalizeRing, primaryActionMeta, sanitizeMultilineText,
  sanitizeStatusText, secondaryActionLabel, supportsNativeUpdate,
} from './src/core/update-check.js';
import { reportToHuman } from './src/core/report.js';
import { TaskManager, memoryAdapter } from './src/core/task-manager.js';
import { getHostLabel } from './src/core/host-capabilities.js';

/**
 * Vue 模块懒加载（宿主形态无 import map 时静默降级）：
 * - 缓存 Promise，并发调用只触发一次动态 import；
 * - 加载失败返回 null 并一次性 warn，绝不阻塞 index.js 主流程；
 * - 独立 Web（vite 打包含 vue）下正常返回模块，InspectModal 功能完整保留。
 */
let vueModulesPromise = null;
function loadVueModules() {
  if (!vueModulesPromise) {
    vueModulesPromise = Promise.all([
      import('./src/ui/vue/mount.js'),
      import('./src/ui/vue/store.js'),
    ]).then(([mount, store]) => ({
      mountInspectModal: mount.mountInspectModal,
      syncPackagesFromState: store.syncPackagesFromState,
    })).catch((err) => {
      try { console.warn('[vue-lazy] Vue modules unavailable, degraded:', err?.message || err); } catch { /* 忽略 */ }
      return { mountInspectModal: null, syncPackagesFromState: null };
    });
  }
  return vueModulesPromise;
}

export {
  TASK_KINDS, TASK_PREFIX, taskKindOf, partialNameFor, hasRoomForPartial,
  persistPartial, createCheckpointThrottle, resumedNote, convertExitForAbort,
  attachConversionProgress, runBatchItems, batchResumeVerdict, seedEntriesFor,
} from './src/app/task-runtime.js';
export { mountDebugProbe };

const HOST_CODE = { st: 'st', luker: 'luker', l: 'luker', pl: 'pl', tt: 'tt', pt: 'pt', 'pt-native': 'pt' };
/* 宿主显示名唯一真源在 core/host-capabilities.js（HOST_LABELS / getHostLabel）。
   此前本文件另有一份同名表，与 UI 侧的宿主表拼写漂移过（Luker vs luker），
   文件名与界面徽标因此对不上。这里只保留两个薄包装，不再持有任何宿主名字面量。 */
const HOST_LABEL = new Proxy({}, {
  get: (_target, key) => getHostLabel(String(key)),
  has: (_target, key) => !!getHostLabel(String(key)),
});

function targetCodeOf(name) {
  return targetCodeByName(name);
}

/**
 * 布局码 → 目标平台**显示名**（`executeGenerate` 消费的是显示名）。
 *
 * 备份计划里存的是布局码（`st`/`l`/`tt`/`pt`，与 `TARGET_PLATFORMS[].code` 同源），
 * 二者是两套词汇：直接拿 `code` 当 `target` 传下去会命中不到任何目标。
 * `l` 与 `st` 在 `code` 上是不同项，故不做合并——按真源表精确匹配，未知码返回空串
 * 由调用方回落到 UI 选择（不猜）。
 *
 * @param {string} platform 布局码
 * @returns {string} 目标平台显示名；未知码返回空串
 */
function targetNameOfPlatform(platform) {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key) return '';
  return TARGET_PLATFORMS.find((p) => String(p.code).toLowerCase() === key)?.name || '';
}

/**
 * 恢复能力矩阵 → 用户可见的拒绝原因。
 *
 * 只在「整包与分项都不可用」时被调用（TT / PT），因此文案必须指向**原生导入路径**，
 * 而不是本插件的前端能力——否则用户会以为是我们没做好（审计 §C5 的分级要求）。
 *
 * @param {object} matrix `hostRestoreMatrix()` 的返回值
 * @returns {string} 已翻译的原因文案
 */
function matrixReasonText(matrix) {
  if (matrix?.reasonKey) return t(matrix.reasonKey);
  return t('restore.incompatible.needConvert');
}

function clockOf(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

let initialized = false;
let modalRefreshHook = null;
/** main() 初始化后赋值；原生界面注入按钮的点击入口（插件加载时就要可点）。 */
let nativePullHook = null;
/** 在途拉取的取消器；宿主原生导出开始时中止插件自己的请求（宿主优先）。 */
let activePullAbort = null;
/** 配额定时刷新句柄与可见性回调引用；单页常驻下不主动销毁，供 HMR / 测试 / 未来卸载路径回收。 */
let quotaTimer = null;
let onVisibilityChange = null;
/** 体检模态的 Vue 挂载句柄；fire-and-forget 拿到后留存，供 disposeMain 回收。 */
let inspectMountHandle = null;
/** 备份计划调度器（可见期心跳 + 宿主事件 + 错失补跑）；`main()` 内惰性创建。 */
let backupPlanRunner = null;
/** 可见性变更订阅（备份计划）；供 disposeMain 统一退订。 */
let backupPlanVisibilityHook = null;
/** 扩展自动更新调度器（总开关关闭即停表）；`main()` 内惰性创建。 */
let autoUpdateScheduler = null;
/** 惰性 Git 远端客户端（与视图各自持有一份；只在真正发请求时创建）。 */
let gitRemoteForAutoUpdate = null;

/** @returns {ReturnType<typeof createGitRemote>} 自动更新专用 Git 远端（带用户代理配置） */
function getGitRemote() {
  if (!gitRemoteForAutoUpdate) {
    gitRemoteForAutoUpdate = createGitRemote({
      getProxyUrl: () => loadSettings().netProxyUrl || '',
    });
  }
  return gitRemoteForAutoUpdate;
}
/** 红队修复：长生命周期订阅的退订函数集中留存，供 disposeMain 统一释放。 */
let unsubscribeExportQueue = null;
let unsubscribeNativeExportWatch = null;
let unsubscribeLogger = null;
let unsubscribeLocaleChange = null;
/** 全边界运行时捕获的卸载函数（window.error / unhandledrejection）。 */
let uninstallGlobalErrorCapture = null;
/** 全局异常弹窗通知钩子（view 初始化后挂载，disposeMain 清理）。 */
let globalErrorNotifyHook = null;

/**
 * 生成一次性的关联 ID（任务 / 请求 / 运行时异常共用同一形态）。
 *
 * 形态 `pfx-<36 进制时间>-<随机>`：既能按字典序近似排序，又能与同一时刻的
 * 其它事件区分。禁止用自增数字：日志面板跨刷新持久化，自增会重号。
 *
 * @param {string} prefix
 * @returns {string}
 */
function newCorrelationId(prefix = 'evt') {
  const time = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${time}-${rand}`;
}

/**
 * 全局全边界捕获（用户 2026-12-07 明令「什么问题都能抓得到」）。
 *
 * 只有 `window.onerror` 与 `window.onunhandledrejection` 能抓到**没进入任何
 * try/catch** 的异常——这类错误此前只出现在控制台，插件日志面板里完全看不到，
 * 用户报障时拿不到任何线索。这里把它们统一接入 `logger.error`：
 * - `UNHANDLED_RUNTIME`：脚本运行时异常（含资源加载失败，带 source/line/col）；
 * - `UNHANDLED_REJECTION`：未处理的 Promise 拒绝（带原始 cause 链）。
 *
 * 纪律：
 * 1. **永不抛出**：捕获器自身异常会让浏览器反复触发 error 事件形成死循环，
 *    所以整段包 try/catch，且不在这里调用任何可能失败的 IO。
 * 2. **去重**：同一帧里同一 message + 同一堆栈只记一次（浏览器对同一异常
 *    可能同时投递 error 与 unhandledrejection）。
 * 3. **幂等安装**：重复 install 不叠加监听器，disposeMain 可整体卸载。
 *
 * @returns {boolean} 是否本次真正安装
 */
function resolveOwnScriptBaseUrl() {
  try {
    return new URL('./', import.meta.url).href;
  } catch {
    return '';
  }
}

function installGlobalErrorCapture(options = {}) {
  if (uninstallGlobalErrorCapture) return false;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return false;
  const filterOpts = {
    isPlugin: typeof options.isPlugin === 'boolean' ? options.isPlugin : Boolean(detectHost()?.isPlugin),
    baseUrl: typeof options.baseUrl === 'string' ? options.baseUrl : resolveOwnScriptBaseUrl(),
  };

  /** 同一异常可能被 error 与 unhandledrejection 同时投递，按指纹去重。 */
  const seen = new Set();
  const fingerprint = (kind, message, stack) => `${kind}|${String(message || '').slice(0, 160)}|${String(stack || '').slice(0, 240)}`;
  const isDuplicate = (fp) => {
    if (seen.has(fp)) return true;
    seen.add(fp);
    // 只保留最近 50 条指纹：长时间运行的页面不该让去重表无限增长。
    if (seen.size > 50) {
      const first = seen.values().next().value;
      seen.delete(first);
    }
    return false;
  };

  const onError = (event) => {
    try {
      // 宿主模式只捕获归属本插件的异常，屏蔽第三方插件、浏览器扩展与跨域盲错 `Script error.`。
      if (!shouldCaptureGlobalError(event, filterOpts)) return;
      // 资源加载失败（<img src> 等）没有 event.error，只有 target/srcElement；
      // 它不是脚本异常，但仍属「用户看到的坏状态」，同样必须可查。
      const target = event?.target;
      const isResource = !event?.error && target && target !== window && (target.src || target.href);
      const resourceUrl = isResource ? String(target.src || target.href || '').slice(0, 300) : '';
      const message = isResource
        ? `${t('log.resourceLoadFailed')} ${String(target.tagName || '')} ${resourceUrl}`.trim()
        : String(event?.message || event?.error?.message || event?.error || 'unknown runtime error');
      const stack = String(event?.error?.stack || '');
      if (isDuplicate(fingerprint('runtime', message, stack))) return;
      const correlationId = newCorrelationId('rt');
      logger.error(message, {
        errorCode: 'UNHANDLED_RUNTIME',
        stage: 'unknown',
        correlationId,
        source: String(event?.filename || (isResource ? (target?.src || target?.href) : '') || ''),
        lineno: Number(event?.lineno) || 0,
        colno: Number(event?.colno) || 0,
        entryName: isResource ? String(target?.tagName || '') : '',
        stack,
        causeChain: event?.error?.cause ? String(event.error.cause?.message || event.error.cause) : '',
        detail: {
          kind: isResource ? 'resource' : 'script',
          name: String(event?.error?.name || ''),
          code: String(event?.error?.code || ''),
          message,
        },
      });
      if (!isResource) {
        globalErrorNotifyHook?.({
          msg: message,
          errorCode: 'UNHANDLED_RUNTIME',
          stage: 'unknown',
          correlationId,
          detail: stack || message,
        });
      }
    } catch { /* 捕获器自身异常绝不能再外泄（会形成 error 事件死循环） */ }
  };

  const onRejection = (event) => {
    try {
      if (!shouldCaptureGlobalRejection(event, filterOpts)) return;
      const reason = event?.reason;
      const message = String(reason?.message || reason || 'unhandled promise rejection');
      const stack = String(reason?.stack || '');
      if (isDuplicate(fingerprint('rejection', message, stack))) return;
      const correlationId = newCorrelationId('rj');
      logger.error(message, {
        errorCode: 'UNHANDLED_REJECTION',
        stage: 'unknown',
        correlationId,
        entryName: String(reason?.entryName || ''),
        stack,
        causeChain: reason?.cause ? String(reason.cause?.message || reason.cause) : '',
        detail: {
          kind: 'promise',
          name: String(reason?.name || ''),
          code: String(reason?.code || ''),
          message,
        },
      });
      globalErrorNotifyHook?.({
        msg: message,
        errorCode: 'UNHANDLED_REJECTION',
        stage: 'unknown',
        correlationId,
        detail: stack || message,
      });
    } catch { /* 同上：绝不二次抛出 */ }
  };

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  uninstallGlobalErrorCapture = () => {
    try { window.removeEventListener('error', onError); } catch { /* 忽略 */ }
    try { window.removeEventListener('unhandledrejection', onRejection); } catch { /* 忽略 */ }
  };
  return true;
}

/**
 * 教程浮层必须直接挂到 `document.body`。
 *
 * 宿主（SillyTavern / Luker 抽屉与模态）祖先常带 `transform` / `filter` / 滚动容器，
 * `position:fixed` 会被困进祖先坐标系——页面一滚，浮层就停在祖先顶部、落在屏幕外。
 * 移到 body 后固定定位才真正相对视口；样式由 `#st-pt-tutorial-overlay` 自有作用域承载。
 */
function portalTutorialOverlay() {
  const overlay = document.getElementById('st-pt-tutorial-overlay');
  if (overlay && overlay.parentElement !== document.body) {
    document.body.appendChild(overlay); // dom-scope:allow 教程浮层必须逃出宿主 transform 祖先
  }
}

/**
 * 判断是否还有「应该独占 Esc」的上层覆盖物。
 *
 * 层级约定（见 style.css）：转换器模态 10000 < 扫码层 10050；原生 `<dialog open>`
 * 与教程浮层同样各自消费 Esc。只要任一上层仍打开，Esc 就不该把整个转换器模态关掉——
 * 否则用户按一次 Esc 会同时丢扫码层和整个工作台。
 */
function hasOpenUpperLayer() {
  if (typeof document === 'undefined') return false;
  const scanLayer = document.getElementById('lan-scan');
  if (scanLayer && !scanLayer.hidden) return true;
  if (document.querySelector('dialog[open]')) return true;
  /* 教程浮层是否打开：判据是 `.open` 类，**不是 hidden 属性**。
     `HTMLElement.hidden` 是反射布尔属性，属性缺失时读取返回 false，
     于是 `!tutorial.hidden` 恒为 true —— 本函数会永远返回 true，
     插件模态的 Esc 分支永远提前 return，整个转换器模态再也关不掉
     （2026-12-08 红队实测：与 workbench-view.js 里已修的同一写法副本）。
     模板 `workbench-template.js` 只有 class + id，显隐靠
     `#st-pt-tutorial-overlay.open{display:block}`。 */
  const tutorial = document.getElementById('st-pt-tutorial-overlay');
  if (tutorial && tutorial.classList.contains('open')) return true;
  return false;
}

function ensureConverterModal() {
  let overlay = document.getElementById('st-converter-modal-overlay');
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.id = 'st-converter-modal-overlay';
  overlay.style.display = 'none';
  const app = document.createElement('div');
  app.className = 'app-container';
  app.id = 'app';
  app.innerHTML = trustedStaticMarkup(getWorkbenchHtml({ isModal: true }));
  applyI18n(app);
  overlay.appendChild(app);
  document.body.appendChild(overlay); // dom-scope:allow 自绘全屏模态必须挂 body
  // 插件界面不允许点击面板外区域关闭：关闭只认页头 × 按钮（用户 2026-11-11 裁定）。
  // Esc 只关最上层：扫码层 / 原生 dialog / 教程浮层各自处理 Esc，不能被这里抢先关掉整个模态。
  // 判据：任一上层覆盖物仍打开时，本次 Esc 交给它，转换器模态保持原状。
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || overlay.style.display === 'none') return;
    if (hasOpenUpperLayer()) return;
    overlay.style.display = 'none';
  });
  if (!initialized) {
    // initialized 只在 main() 成功后由 main 结尾置位；失败重置以便重试（红队修复）。
    main(app).catch((err) => {
      initialized = false;
      logger.error(`[init] main 初始化失败，可重试: ${err?.message || err}`);
    });
  }
  return overlay;
}

export function openConverterModal() {
  if (typeof document === 'undefined') return;
  ensureConverterModal().style.display = 'flex';
  modalRefreshHook?.();
}

async function main(root) {
  portalTutorialOverlay();
  const host = detectHost();
  const hostKey = host.isPlugin ? (HOST_CODE[host.platform] || 'st') : 'st';
  root.dataset.host = hostKey;

  const settings = loadSettings();
  // 日志阈值默认 WARN；设置可切 debug / info / error。所有级别始终入账，不因阈值丢弃。
  logger.setLevel(settings.logLevel || 'warn');
  logger.debug(`[init] host=${host.platform} plugin=${host.isPlugin} logLevel=${logger.getLevel()} version=${APP_VERSION}`);
  /** 浏览器侧存储审查 provider（只读；与宿主无关，Node/Web/插件三形态同一份）。 */
  const browserStorageProvider = createBrowserStorageProvider();

  const state = {
    packages: [],
    nodesById: new Map(),
    extensionsById: new Map(),
    layoutById: new Map(),
    planCache: new Map(),
    busy: false,
    /** 备份计划快照（`listBackupPlans()` 的内存镜像，供修剪偏好与调度器同步读取）。 */
    backupPlans: [],
    /** 最近一次计划执行状态（`backup-plan-runner` 的 onState，供视图展示）。 */
    backupPlanState: null,
  };

  /** 本次待导出（内存队列）：产物统一出口，不入库直到用户点「存入工作区」。 */
  const exportQueue = new ExportQueue();
  /** 惰性初始化：Node 测试环境不得在 import 期触碰 Authority / OPFS。 */
  let taskManagerPromise = null;
  /** 上次暂停的转换（跨重载经 localStorage 恢复；仅保存 taskId/pkgId/target）。 */
  let pendingResume = readPausedMarker();
  /** @type {ReturnType<typeof createConversionRunner>|null} */
  let conversionRunner = null;
  /** 连续任务队列：生成批次可排队，支持暂停 / 继续 / 中断 / 排序。 */
  const taskQueue = [];
  /** 已结束任务保留展示（最多 20 条）；不参与执行，可手动移除。 */
  const queueFinished = [];
  /** 不进入串行队列的短任务记录（下载 / 复制回 / 导入 / 云端下载等），供日志页签全量展示。 */
  const activityTasks = [];
  const rememberActivity = (job) => {
    activityTasks.push(job);
    while (activityTasks.length > 200) activityTasks.shift();
  };
  const rememberFinished = (job) => {
    queueFinished.push(job);
    while (queueFinished.length > 200) queueFinished.shift();
  };
  let taskSeq = 0;
  let queueBusy = false;
  let queueCurrent = null;
  /** 最近一次生成落库的产物 id（自动备份流程用来定位导出包）。 */
  let lastCreatedIds = [];
  /** 恢复 / 云端备份的协作式取消标记（在批次边界与上传循环内检查）。 */
  let restoreCancelRequested = false;
  let cloudCancelRequested = false;
  const queueSnapshot = () => [
    ...(queueCurrent ? [queueCurrent] : []),
    ...taskQueue,
    ...queueFinished,
    ...activityTasks,
  ].map((job) => ({
    id: job.id,
    type: job.type || 'task',
    label: job.label,
    status: job.status,
    pct: job.pct || 0,
    canPause: job.canPause !== false,
    canAbort: job.canAbort !== false,
    createdAt: job.createdAt || 0,
    startedAt: job.startedAt || 0,
    finishedAt: job.finishedAt || 0,
    detail: job.detail || '',
    error: job.error || '',
    /* 结构化诊断必须整体透传给视图：此前这里只拷 `detail/error`，
       `diagnoseJobError()` 写下的 errorStage/errorCode/errorReason/errorHint/errorEntry
       在快照处被整段丢掉 ⇒ `.lq-error-box` 永远拿不到阶段与错误码，失败条目退化成
       一句纯文本（用户 2026-12-05 明令禁止的「详见日志」）。
       correlationId / helpTopic / docSlug / suggestLog 一并透传：
       队列行据此渲染三联引导，且与日志面板用同一个 ID 互相定位。 */
    errorStage: job.errorStage || '',
    errorCode: job.errorCode || '',
    errorReason: job.errorReason || '',
    errorHint: job.errorHint || '',
    errorEntry: job.errorEntry || '',
    errorDetail: job.errorDetail || '',
    errorHelpTopic: job.errorHelpTopic || '',
    errorDocSlug: job.errorDocSlug || '',
    errorSuggestLog: job.errorSuggestLog === true,
    correlationId: job.errorCorrelationId || job.correlationId || '',
  }));
  const syncQueue = () => { try { view.setTaskQueue(queueSnapshot()); } catch { /* 视图尚未创建 */ } };
  const setQueueProgress = (pct) => {
    if (!queueCurrent) return;
    queueCurrent.pct = Math.max(0, Math.min(100, Number(pct) || 0));
    syncQueue();
  };
  /**
   * 记录不进入串行队列的操作（下载 / 复制回 / 导入 / 云端下载等）。
   * 返回 updater，供调用方推进进度并收尾；失败必须显式 fail，不能静默丢。
   */
  function recordActivity({ type = 'task', label = '', detail = '', pct = 0 } = {}) {
    const job = {
      id: `a${++taskSeq}`,
      type,
      label: label || t('taskq.title'),
      status: 'running',
      pct: Math.max(0, Math.min(100, Number(pct) || 0)),
      detail: String(detail || ''),
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: 0,
      canPause: false,
      canAbort: false,
    };
    rememberActivity(job);
    syncQueue();
    return {
      update(nextPct, nextDetail) {
        if (nextPct !== undefined && nextPct !== null) job.pct = Math.max(0, Math.min(100, Number(nextPct) || 0));
        if (nextDetail !== undefined && nextDetail !== null) job.detail = String(nextDetail);
        syncQueue();
      },
      done(nextDetail) {
        job.status = 'done';
        job.pct = 100;
        job.finishedAt = Date.now();
        if (nextDetail !== undefined) job.detail = String(nextDetail || '');
        syncQueue();
      },
      fail(err) {
        const correlationId = job.correlationId || newCorrelationId('act');
        const msg = String(err?.message || err || t('taskq.failUnknown'));
        job.correlationId = correlationId;
        job.status = 'failed';
        job.finishedAt = Date.now();
        job.error = msg;
        job.errorStage = String(job.type || 'task');
        job.errorCode = String(err?.code || err?.name || 'ACTIVITY_FAILED');
        job.errorReason = msg;
        job.errorDetail = String(err?.stack || msg);
        logger.error(`${job.label}: ${msg}`, {
          errorCode: job.errorCode,
          stage: job.errorStage,
          correlationId,
          detail: job.errorDetail,
        });
        syncQueue();
        view?.notifyFailure?.({
          msg: `${job.label}: ${msg}`,
          stage: job.errorStage,
          errorCode: job.errorCode,
          correlationId,
          detail: job.errorDetail,
        });
      },
    };
  }

  async function getTaskManager() {
    if (!taskManagerPromise) {
      taskManagerPromise = (async () => {
        let adapter = null;
        try {
          const mod = await import('./src/storage/authority-store.js');
          adapter = (await mod.createCheckpointAdapter?.()) || null;
        } catch { adapter = null; }
        // Authority 不可用时退回内存适配器；跨重载的续传靠 OPFS 半成品 + localStorage 标记。
        return new TaskManager(adapter || memoryAdapter());
      })();
    }
    return taskManagerPromise;
  }

  const pkgById = (id) => state.packages.find((pkg) => pkg.id === id) || null;

  /** 局域网面板在视图构造之后才挂载；用先声明的引用避免 TDZ。 */
  let lanPanel = null;

  async function blobOf(pkg) {
    if (!pkg) return null;
    if (pkg.blob) return pkg.blob;
    const record = await getFile(pkg.id);
    pkg.blob = record?.blob || null;
    return pkg.blob;
  }

  /** 包内 `.git` 历史缓存：同一个包/扩展只解一次 packfile。 */
  const packageGitCache = new Map();
  async function readPackageGit(pkgId, name) {
    const key = `${pkgId}|${String(name || '')}`;
    if (packageGitCache.has(key)) return packageGitCache.get(key);
    const pkg = pkgById(pkgId);
    if (!pkg) return { ok: false, reason: 'no-package' };
    const blob = await blobOf(pkg);
    if (!blob) return { ok: false, reason: 'no-blob' };
    const reader = await zipIo.openReader(blob);
    try {
      const result = await readGitHistoryFromEntries(reader.entries(), {
        extensionName: String(name || ''),
        maxCommits: 50,
      });
      packageGitCache.set(key, result);
      if (packageGitCache.size > 24) {
        const first = packageGitCache.keys().next().value;
        if (first) packageGitCache.delete(first);
      }
      return result;
    } catch (err) {
      const result = { ok: false, reason: err?.message || String(err) };
      packageGitCache.set(key, result);
      return result;
    } finally {
      await reader.close();
    }
  }

  function toPackage(record) {
    const zone = zoneOfOrigin(record.origin);
    const rawLayout = record.layout && record.layout !== 'unknown'
      ? record.layout
      : (state.layoutById.get(record.id) || 'unknown');
    const layout = rawLayout || 'unknown';
    const sizeBytes = record.size || 0;
    return {
      id: record.id,
      zone,
      host: HOST_CODE[layout] || 'unknown',
      name: record.name || record.id,
      size: fmtMB(sizeBytes / (1024 * 1024)),
      mb: sizeBytes / (1024 * 1024),
      rawBytes: record.rawBytes || (record.metadata?.rawBytes || 0),
      rawMb: (record.rawBytes || record.metadata?.rawBytes)
        ? Math.round(((record.rawBytes || record.metadata.rawBytes) / (1024 * 1024)) * 10) / 10
        : 0,
      uncompressedMb: (record.rawBytes || record.metadata?.rawBytes)
        ? Math.round(((record.rawBytes || record.metadata.rawBytes) / (1024 * 1024)) * 10) / 10
        : 0,
      ts: record.createdAt || Date.now(),
      time: clockOf(record.createdAt),
      /** 产物声明的目标布局（转换时写入）；用于区分结构相同但平台不同的 TT / PT 包。 */
      declaredLayout: (record.role === 'output' && record.layout && record.layout !== 'unknown') ? record.layout : '',
      originCode: record.origin,
      sourceDeviceId: String(record.metadata?.sourceDeviceId || ''),
      sourceDeviceLabel: String(record.metadata?.sourceDeviceLabel || ''),
      metadata: record.metadata || {},
      autoFlow: String(record.metadata?.autoFlow || ''),
      origin: record.origin === ORIGINS.LAN ? t('origin.remote')
        : record.origin === ORIGINS.EXPORT_COPY ? t('origin.exportCopy')
        : record.origin === ORIGINS.SPLIT_PART ? t('origin.split')
          : zone === 'export' ? t('origin.exportCopy')
            : t('origin.local'),
      readonly: false,
      unrecognized: layout === 'unknown',
      split: 0,
      nodes: state.nodesById.get(record.id) || [],
      extensions: state.extensionsById.get(record.id) || [],
      blob: null,
    };
  }

  async function syncPackages() {
    const vue = await loadVueModules();
    const syncToStore = () => {
      if (!vue.syncPackagesFromState) return;
      try { vue.syncPackagesFromState(state.packages); } catch (err) { console.warn('[vue-store] package sync skipped:', err?.message || err); }
    };
    if (!isStorageSupported()) {
      state.packages = [];
      view.setPackages([]);
      syncToStore();
      return;
    }
    try {
      const records = await listStoredFiles();
      state.packages = records.filter((r) => Object.hasOwn(ORIGIN_ZONE, r.origin)).map(toPackage);
      view.setPackages(state.packages);
      syncToStore();
    } catch (err) {
      // 红队修复：读取失败不再清空包列表；保留上次成功的列表并顶部告警，避免误删视图数据。
      logger.warn(t('log.workspaceReadFailed', { msg: err.message }));
      view.toast(t('log.workspaceReadFailed', { msg: err.message }));
      syncToStore();
    }
    void refreshStorageQuota();
  }

  /**
   * 独立 Web / 无宿主形态：把仓库文件写进当前勾选的数据包（源包），随包导出。
   *
   * 与宿主形态的分工：宿主形态由宿主服务端克隆进扩展目录；这里没有宿主端点可用，
   * 因此注入源包 —— 下游 `detectFromReader` / `routeSource` / `targetEntryPath` 全部照常工作。
   * 落点按**源包布局**决定（ST/L 摊平 `extensions/`，TT `data/default-user/extensions/`），
   * 保证转换时能被认成扩展，而不是一堆散文件。
   *
   * @param {Array<{url:string,ref?:string,branch?:string,credential?:object}>} entries
   * @param {{onEntry?:Function,onLog?:Function}} hooks
   * @returns {Promise<Array<{url:string,branch:string,status:string,error?:string}>>}
   */
  async function installExtensionsIntoPackage(entries, { onEntry, onLog } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const results = [];
    if (!list.length) return results;

    const fail = (entry, error) => {
      onEntry?.({ url: entry.url, branch: entry.branch || '', status: 'failed', error });
      onLog?.(`[${new Date().toISOString()}] FAIL ${entry.url}: ${error}`);
      results.push({ url: entry.url, branch: entry.branch || '', status: 'failed', error });
    };

    const selectedIds = [...(view.getState().selectedPkgs || [])];
    const targetPkg = selectedIds
      .map((id) => state.packages.find((pkg) => pkg.id === id))
      .find((pkg) => pkg && pkg.zone === 'import');
    if (!targetPkg) {
      for (const entry of list) fail(entry, t('extmgr.webNoPackage'));
      return results;
    }

    const sourceBlob = await blobOf(targetPkg);
    if (!sourceBlob) {
      for (const entry of list) fail(entry, t('extmgr.webNoPackage'));
      return results;
    }
    let layout = 'unknown';
    try {
      const detected = await detectLayout(sourceBlob);
      layout = ['st', 'l', 'tt', 'unknown'].includes(detected?.layout) ? detected.layout : 'unknown';
      if (detected?.layout === 'pt-native') {
        for (const entry of list) fail(entry, t('extmgr.webPtNative'));
        return results;
      }
    } catch {
      layout = 'unknown';
    }

    const injected = [];
    for (const entry of list) {
      const parsed = parseRepoUrl(entry.url);
      if (!parsed?.ok) { fail(entry, 'parse'); continue; }
      onEntry?.({ url: entry.url, branch: entry.branch || '', status: 'installing' });
      onLog?.(`[${new Date().toISOString()}] fetch ${entry.url} (${entry.branch || 'default branch'})${entry.credential?.secret ? ' · 已注入凭据' : ''}`);
      /* 凭据优先用调用方给的；缺失时按仓库回查账号表 —— 视图侧的匹配结果不能当作唯一来源。 */
      let credential = entry.credential?.secret ? entry.credential : null;
      if (!credential) {
        const matched = findAccountFor(loadSettings().gitAccounts, parsed);
        if (matched?.secret) {
          credential = { kind: matched.username ? 'basic' : 'token', site: matched.site, username: matched.username, secret: matched.secret };
        }
      }
      const account = credential?.secret
        ? { site: credential.site, username: credential.username || '', secret: credential.secret }
        : null;
      // eslint-disable-next-line no-await-in-loop —— 逐仓库串行：单仓库可能几百个文件，且要能随时中止
      const download = await downloadRepoFiles({
        repo: parsed,
        ref: entry.ref || entry.branch || '',
        account,
        fetchImpl: typeof fetch === 'function' ? fetch.bind(globalThis) : null,
        onProgress: ({ done, total }) => {
          if (done === total || done % 100 === 0) {
            onLog?.(`[${new Date().toISOString()}] ` + t('log.webExtProgress', { repo: parsed.repo, done, total }));
          }
        },
      });
      if (!download.ok) { fail(entry, download.reason); continue; }
      const kind = classifyRepoFiles(download.files);
      if (!kind.ok) {
        fail(entry, kind.reason === 'server-plugin' ? t('extmgr.webServerPlugin') : t('extmgr.webNoManifest'));
        continue;
      }
      const name = extensionDirName(parsed);
      const rows = buildInjectionEntries(download.files, name, layout);
      if (!rows.length) { fail(entry, t('extmgr.webNoManifest')); continue; }
      injected.push(...rows);
      onEntry?.({ url: entry.url, branch: entry.branch || '', status: 'ok' });
      onLog?.(`[${new Date().toISOString()}] OK ${entry.url} → ` + t('log.webExtOk', { root: injectionRoot(name, layout), n: rows.length }));
      results.push({ url: entry.url, branch: entry.branch || '', status: 'ok' });
    }

    if (!injected.length) return results;
    try {
      const augmented = await augmentZip(sourceBlob, injected, {});
      const id = `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const baseName = String(targetPkg.name || 'package').replace(/\.zip$/i, '');
      const name = `${baseName} ${t('extmgr.webPackSuffix')}.zip`;
      await saveFile({
        id, name, size: augmented.size, blob: augmented, role: 'source', origin: ORIGINS.UPLOAD,
        layout: layout || 'unknown',
        metadata: { importedAt: Date.now(), injectedExtensions: injected.length },
      });
      await syncPackages();
      view.setActivePackage?.(id);
      logger.success(t('extmgr.webInjected', { name, n: injected.length }));
    } catch (err) {
      logger.error(t('log.webExtInjectFail', { msg: err?.message || String(err) }));
      for (const r of results) {
        if (r.status === 'ok') { r.status = 'failed'; r.error = `inject: ${err?.message || err}`; }
      }
    }
    return results;
  }

  /** 读取包内 `_convert/extensions-manifest.json`；没有则返回空数组。只解压这一条。 */
  async function readPackageExtensionManifest(blob) {
    const reader = await zipIo.openReader(blob);
    try {
      for await (const entry of reader.entries()) {
        const entryName = String(entry.fileName || '').replace(/\\/g, '/');
        if (entryName === '_convert/extensions-manifest.json') {
          const text = decodeUtf8(await entry.read());
          return normalizeManifestEntries(JSON.parse(text));
        }
        try { entry.skip?.(); } catch { /* 目录条目 / 已跳过 */ }
      }
    } catch {
      return [];
    } finally {
      await reader.close();
    }
    return [];
  }

  /** 读包内分卷清单（异步、失败返回 null，不假装有 splitId）。 */
  async function readSplitManifest(blob) {
    if (!blob) return null;
    const reader = await zipIo.openReader(blob);
    try {
      for await (const entry of reader.entries()) {
        const entryName = String(entry.fileName || '').replace(/\\/g, '/');
        if (entryName === '_convert/split-manifest.json') {
          const text = decodeUtf8(await entry.read());
          const data = JSON.parse(text);
          return data && data.splitId ? data : null;
        }
        try { entry.skip?.(); } catch { /* 已跳过 */ }
      }
    } catch {
      return null;
    } finally {
      await reader.close();
    }
    return null;
  }

  async function ensurePlan(pkgId, targetName = null) {
    logger.debug(`[plan] start pkg=${pkgId} target=${targetName || view.getState().target}`);
    const pkg = pkgById(pkgId);
    if (!pkg) return null;
    const code = targetCodeOf(targetName || view.getState().target);
    const key = `${pkgId}::${code}`;
    // 清单读取不依赖 plan 缓存：即使整包被判定「未识别」，也要能在插件里看到扩展清单。
    if (!pkg.extManifest) {
      const b = await blobOf(pkg);
      if (b) pkg.extManifest = await readPackageExtensionManifest(b).catch(() => []);
    }
    if (state.planCache.has(key)) return state.planCache.get(key);
    const blob = await blobOf(pkg);
    if (!blob) { logger.warn(t('log.scanSkipped', { name: pkg.name })); return null; }
    view.setProgress(6, t('progress.scanning', { name: pkg.name }));
    logger.info(t('log.scanStart', { name: pkg.name, size: (blob.size / 1048576).toFixed(1), target: code.toUpperCase() }));
    try {
      const plan = await runPlanTask({
        source: blob,
        target: code,
        options: {
          selection: {},
          excludedPaths: new Set(),
          // 完整清单：所有可选项都进树；勾选/虚拟节点只在导出时生效（R9）
          includeCache: true,
          includeBackups: true,
          includeAppPrivate: true,
          pruneBuiltinAssets: false,
          keepDevFiles: true,
          extensionMode: 'full',
          gitMode: 'keep',
        },
      });
      const tree = buildChartTree(plan);
      state.planCache.set(key, { plan, tree, target: code });
      state.nodesById.set(pkgId, tree);
      state.extensionsById.set(pkgId, plan.extensions || []);
      const hasValidSourceLayout = Boolean(plan.sourceLayout && plan.sourceLayout !== 'unknown');
      if (hasValidSourceLayout && !pkgById(pkgId)?.declaredLayout) {
        state.layoutById.set(pkgId, plan.sourceLayout);
      }
      const live = pkgById(pkgId);
      if (live) {
        live.nodes = tree;
        live.extensions = plan.extensions || [];
        // 源存储引擎：Luker 下选中包后自动切到该引擎（不再停留在「跟随源包」）。
        live.sourceEngine = plan.sourceEngine?.kind || '';
        // 扩展作用域诊断（同名覆盖 / 自带插件）：UI 顶部汇总条与行内指引的唯一数据源。
        live.extensionScopes = plan.extensionScopes || null;
        live.extManifest = pkg.extManifest || [];
        // 产物包保留转换时声明的目标布局：PT 产物与 TT 结构相同，重新识别只会得到 tt。
        if (!live.declaredLayout && hasValidSourceLayout) {
          live.host = HOST_CODE[plan.sourceLayout] || live.host;
          if (live.unrecognized) {
            updateFileLayout(pkgId, plan.sourceLayout).catch(() => {});
          }
        }
        live.unrecognized = !hasValidSourceLayout || plan.totalSourceFiles === 0;
        live.rawBytes = plan.totalSourceBytes || 0;
        live.rawMb = Math.round(((plan.totalSourceBytes || 0) / (1024 * 1024)) * 10) / 10;
        live.uncompressedMb = live.rawMb;
      }
      view.setPackages(state.packages);
      view.setProgress(0, t('progress.scanDone'));
      logger.info(t('log.scanDone', { name: pkg.name, files: plan.totalSourceFiles, groups: tree.length }));
      return state.planCache.get(key);
    } catch (err) {
      logger.error(t('log.scanFailed', { name: pkg.name, msg: err.message }));
      view.setProgress(0, t('progress.scanFailed'));
      return null;
    }
  }

  /** 远程接收同名包自动加序号：`name.zip` → `name (2).zip`，绝不覆盖。 */
  function uniqueRemoteName(name, used) {
    if (!used.has(name)) return name;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 2; i < 10_000; i += 1) {
      const candidate = `${base} (${i})${ext}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base} (${Date.now()})${ext}`;
  }

  async function importFiles(files, { remote = false, sourceDevice = null } = {}) {
    if (view.isTutorialMode?.()) { view.toast(t('settings.dataImportTutorial')); return 0; }
    logger.debug(`[import] received ${files?.length || 0} file(s) remote=${!!remote}: ${(files || []).map((f) => f?.name).filter(Boolean).join(', ')}`);
    const list = [...(files || [])];
    if (!list.length) return;
    if (!isStorageSupported()) { view.toast(t('toast.storageUnsupported')); return; }
    const used = new Set(state.packages.map((p) => p.name));
    const act = recordActivity({
      type: 'import',
      label: t('taskq.labelImport', { n: list.length }),
    });
    let imported = 0;
    let failed = 0;
    for (const file of list) {
      const name = remote ? uniqueRemoteName(file.name, used) : file.name;
      used.add(name);
      const id = `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      let detectedLayout = 'unknown';
      let detectedHandle = '';
      try {
        const det = await detectLayout(file);
        if (det?.layout) detectedLayout = det.layout;
        if (det?.handle) detectedHandle = det.handle;
      } catch {
        // 损坏/不可读文件保留 unknown，由后续体检或规划阶段给出明确告警。
      }
      // 红队修复：saveFile 在存储不可用时返回 null；此前无视为成功，导致计数虚报。
      const saved = await saveFile({
        id, name, size: file.size, blob: file, role: 'source',
        layout: detectedLayout,
        origin: remote ? ORIGINS.LAN : ORIGINS.UPLOAD,
        metadata: {
          importedAt: Date.now(),
          ...(detectedHandle ? { handle: detectedHandle } : {}),
          ...(remote ? { remote: true } : {}),
          ...(sourceDevice?.deviceId ? { sourceDeviceId: String(sourceDevice.deviceId) } : {}),
          ...(sourceDevice?.deviceLabel ? { sourceDeviceLabel: String(sourceDevice.deviceLabel) } : {}),
          ...(sourceDevice?.receivedAt ? { receivedAt: Number(sourceDevice.receivedAt) } : {}),
        },
      });
      if (!saved) {
        failed += 1;
        logger.warn(t('log.workspaceReadFailed', { msg: `${name}: saveFile 返回 null` }));
        continue;
      }
      act.update(((imported + failed) / Math.max(1, list.length)) * 100, name);
      logger.info(t(remote ? 'log.received' : 'log.imported', { name }));
      imported += 1;
    }
    await syncPackages();
    if (remote) view.setZone('import');
    const newest = state.packages.filter((p) => p.zone === 'import').sort((a, b) => b.ts - a.ts)[0];
    if (newest) {
      await ensurePlan(newest.id);
      Object.assign(settings, loadSettings());
      view.applySettings?.(settings);
      view.setActivePackage(newest.id, { exclusive: true });
    }
    act.done();
    view.toast(t(remote ? 'toast.receivedCount' : 'toast.importedCount', { n: imported }));
    if (failed) view.toast(t('toast.privateUploadFailed'));
  }

  /** 局域网发送源：当前勾选的数据包（导入区与导出区均可直发，控制器拿到的已是可 slice 的 File）。 */
  async function getSendTargets() {
    const selected = view.getState().selectedPkgs;
    const targets = [];
    for (const id of selected) {
      const pkg = state.packages.find((p) => p.id === id);
      if (!pkg) continue;
      const blob = await blobOf(pkg);
      if (!blob) { logger.warn(t('log.sendSkipped', { name: pkg.name })); continue; }
      targets.push(new File([blob], pkg.name, { type: 'application/zip', lastModified: pkg.ts || Date.now() }));
    }
    return targets;
  }

  function downloadBlob(blob, name) {
    const res = triggerBlobDownload(blob, name);
    if (!res?.ok) {
      throw new Error(`download-${res?.reason || 'failed'}: ${String(name || '')}`);
    }
    return res;
  }

  function saveJsonDownload(data, name) {
    const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
    downloadBlob(blob, name);
  }

  function assetListFileName(source) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `extensions-asset-list_${source}_${stamp}.json`;
  }

  /** 扩展清单首次导出前的一次性教程（尤其说明 file:// 不可用）。 */
  async function ensureAssetListGuide() {
    try { if (localStorage.getItem('stpt.assetListGuideSeen') === '1') return; } catch { /* 隐私模式 */ }
    await new Promise((resolve) => {
      // 红队修复：view.openModal 不支持 onClose；Escape / × 关闭原生 dialog 时
      // 既不走按钮 onClick 也不走 onCancel，Promise 会悬挂。注册一次性 close 兜底 settle。
      const dlg = typeof document !== 'undefined' ? document.getElementById('confirm-dialog') : null;
      const settle = () => { dlg?.removeEventListener('close', settle); resolve(); };
      dlg?.addEventListener('close', settle);
      view.openModal(
        t('assetList.guideTitle'),
        t('assetList.guideDesc'),
        '<ul class="asset-guide"><li>' + t('assetList.guide1') + '</li><li>' + t('assetList.guide2') + '</li><li>' + t('assetList.guide3') + '</li></ul>',
        [{ label: t('modal.confirm'), primary: true, onClick: () => {
          try { localStorage.setItem('stpt.assetListGuideSeen', '1'); } catch { /* 隐私模式 */ }
          view.closeModal();
          settle();
        } }],
      );
    });
  }

  /**
   * 导出宿主扩展资产列表（官方扁平数组）。
   *
   * 事实边界：宿主 discover 只给目录名/类型，URL 来自各扩展 `manifest.json` 的
   * `homePage`。因此可能出现「有扩展、但没有可导入地址」——此时如实提示，不生成空文件。
   * `names` 给定时只导出勾中的扩展（扩展管理里的「导出扩展清单」）。
   * @param {{names?:string[]}} [request]
   */
  async function exportHostAssetList(request = {}) {
    await ensureAssetListGuide();
    const result = await listHostExtensions(host.platform);
    if (!result.ok) {
      view.toast(t('toast.assetListUnavailable'));
      logger.warn(`${t('toast.assetListUnavailable')}: ${result.reason || result.status || ''}`);
      return;
    }
    const picked = Array.isArray(request.names) ? new Set(request.names.filter(Boolean)) : null;
    const hostItems = (result.items || [])
      .filter((item) => item.sourceType !== 'system')
      .filter((item) => !picked || picked.has(String(item.id || item.folder || item.name || '')));
    if (!hostItems.length) {
      view.toast(t('toast.assetListEmpty', { total: 0 }));
      return;
    }
    const list = buildAssetList(hostItems);
    const summary = summarizeExtensions(hostItems);
    if (!list.length) {
      view.toast(t('toast.assetListEmpty', { total: summary.total }));
      logger.warn(t('log.assetListEmpty', { total: summary.total }));
      return;
    }
    saveJsonDownload(list, assetListFileName('host'));
    view.toast(t('toast.assetListExported', { n: list.length }));
    logger.info(t('log.assetListExported', { n: list.length, total: summary.total }));
  }

  /**
   * 导出数据包内扩展的资产列表。
   * 元数据来自 `plan-preview` 已缓存的 `pkg.extensions`，不二次扫描 zip。
   * @param {string[]} pkgIds
   */
  async function exportPackageAssetList(pkgIds) {
    await ensureAssetListGuide();
    const ids = (Array.isArray(pkgIds) ? pkgIds : []).filter(Boolean);
    if (!ids.length) {
      view.toast(t('toast.assetListNoPackage'));
      return;
    }
    const raws = [];
    for (const id of ids) {
      await ensurePlan(id);
      raws.push(...(state.extensionsById.get(id) || []));
    }
    const derived = raws.map((ext) => deriveExtensionEntry({ ...ext, mode: 'manifest' }));
    const list = buildAssetList(derived);
    const summary = summarizeExtensions(derived);
    if (!list.length) {
      view.toast(t('toast.assetListEmpty', { total: summary.total }));
      logger.warn(t('log.assetListEmpty', { total: summary.total }));
      return;
    }
    saveJsonDownload(list, assetListFileName('pack'));
    view.toast(t('toast.assetListExported', { n: list.length }));
    logger.info(t('log.assetListExported', { n: list.length, total: summary.total }));
  }

  /** 图表卡 / 空态拉取卡的统一导出入口。 */
  async function exportAssetList(request = {}) {
    if (request.source === 'host') return exportHostAssetList(request);
    return exportPackageAssetList(request.pkgIds);
  }

  /**
   * 把当前选中的导入包备份到云端（S3 / WebDAV）。
   *
   * 两种模式（用户 2026-11-09 裁定 D-8 / D-9）：
   * - `full`：每次一个时间戳快照，互不覆盖，保留最近 N 份；
   * - `set`：内容寻址备份集，只传新增/修改条目，每版一张完整清单。
   *
   * 加密可选：`config.passphrase` 非空即启用；分片逐片加密，不整包入内存。
   */
  async function backupSelectedToCloud({
    provider = 's3', config = {}, mode = 'full', setName = 'default', retention = 10, signal = null,
    ids: passedIds = null,
    requireSanitizedGuard = false,
  } = {}) {
    // 2026-11-14 修 bug：选中包的真源在**视图状态**（`view.getState().selectedPkgs`），
    // 本作用域的 `state` 没有该字段 ⇒ 旧写法 `[...undefined]` 抛 TypeError，
    // 云端备份按钮自状态重构后对真实用户一直是坏的（单测只覆盖 runner 纯逻辑，没覆盖这段接线）。
    // 2026-11-17：自动备份流程可显式传入 ids（自动生成的导出包不一定在左侧勾选集合里）。
    const ids = Array.isArray(passedIds) && passedIds.length
      ? [...passedIds]
      : [...(view.getState().selectedPkgs || [])];
    if (!ids.length) { view.toast(t('toast.selectPackFirst')); return { ok: false, reason: 'empty' }; }
    if (mode === 'set' && ids.length !== 1) { view.toast(t('cloud.setSinglePack')); return { ok: false, reason: 'set-single-pack' }; }
    /* set 模式 = 「这一版的完整内容」快照。把增量补丁当快照上传是**最隐蔽的数据损坏**：
       清单里只记变更项，`latest` 却指向它 ⇒ 之后恢复拿到一个「每步都成功」的残缺包
       （审计 §C.4 / transfer-hardening 的 4b 条）。
       这里做**名字级前置拒绝**，能在开包之前就给出文案，省掉一次白读；
       内容级兜底（包内含 `_delta_manifest.json`）由 `openEntrySession` 的
       `enforceCompleteSnapshot` 负责，两层不互相替代。 */
    if (mode === 'set') {
      const only = state.packages.find((p) => p.id === ids[0]);
      if (only && isDeltaArchiveName(only.name)) {
        const msg = t('cloud.deltaNotAllowedInSet');
        view.toast(msg);
        logger.warn(msg);
        return { ok: false, reason: 'delta-not-allowed' };
      }
    }
    if (state.busy) return { ok: false, reason: 'busy' };
    const target = createTransferTarget({
      kind: provider === 'webdav' ? 'webdav' : 's3',
      config,
      fetchImpl: (url, init) => fetch(url, init),
      proxyUrl: loadSettings().netProxyUrl || '',
    });
    if (!target.ready) { view.toast(t('cloud.notConfigured')); return { ok: false, reason: 'not-ready' }; }

    state.busy = true;
    try {
      const passphrase = String(config.passphrase || '');
      if (provider === 'webdav' && config.prefix && typeof target.ensureCollection === 'function') {
        const collection = await target.ensureCollection(config.prefix);
        if (!collection.ok) {
          view.toast(t('cloud.error', { msg: collection.message || collection.code || 'mkcol-failed' }));
          return { ok: false, reason: collection.code || 'mkcol-failed' };
        }
      }

      if (mode === 'plain') {
        // 与侧栏选中列表共用同一选择：不做快照命名、不做保留策略，按原包名上传。
        let uploaded = 0;
        let skipped = 0;
        let failed = 0;
        let encryptedPackages = 0;
        for (const id of ids) {
          if (signal?.aborted) break;
          const pkg = state.packages.find((p) => p.id === id);
          if (!pkg) { failed += 1; continue; }
          const blob = await blobOf(pkg);
          if (!blob) {
            failed += 1;
            logger.warn(t('cloud.backupMissingBlob', { name: pkg.name }));
            continue;
          }
          /* 上传前脱敏门禁的条目清单：与 entryCount 同一次读取，不额外解压一遍包。
             读取失败时保持 null（=不传），门禁语义由 runner 决定，不在这里伪造空清单。 */
          let entryCount = null;
          let entriesForGuard = null;
          try {
            const manifest = await readZipEntryManifest(blob);
            entryCount = manifest.length;
            /* 仅在显式开启脱敏门禁（requireSanitizedGuard === true）时才送入 preUploadGuard；
               私有云端备份默认保留角色卡与凭据文件，与 backup-set-runner 语义一致。 */
            if (requireSanitizedGuard) {
              entriesForGuard = manifest.map((entry) => ({ path: String(entry?.name || '') }));
            }
          } catch {
            entryCount = null;
            entriesForGuard = null;
          }
          const runner = createTransferRunner({
            target,
            passphrase,
            signal,
            requireSanitizedGuard,
            onProgress: (progress) => {
              if (progress.phase !== 'uploading') return;
              const pct = 15 + Math.round((progress.uploadedBytes / Math.max(1, progress.totalBytes)) * 80);
              view.setProgress(pct, t('cloud.uploadingChunk', {
                done: progress.uploadedChunks,
                total: progress.totalChunks,
              }));
            },
          });
          const result = await runner.upload({
            blob,
            name: objectKey(config.prefix, pkg.name),
            contentType: 'application/zip',
            entryCount,
            entriesForGuard,
          });
          if (!result.ok) {
            failed += 1;
            logger.error(t('cloud.backupItemFailed', { name: pkg.name, msg: result.code || result.message }));
            continue;
          }
          if (result.encrypted) encryptedPackages += 1;
          if (result.skipped) skipped += 1;
          else uploaded += 1;
        }
        if (signal?.aborted) {
          view.setProgress(0, t('progress.aborted'));
          return { ok: false, aborted: true };
        }
        const summary = { uploaded, skipped, failed, encrypted: encryptedPackages };
        view.setProgress(100, t('cloud.uploadDone', summary));
        view.toast(t('cloud.uploadDone', summary));
        logger.info(t('cloud.uploadDone', summary));
        return { ok: failed === 0 && (uploaded + skipped) > 0, summary };
      }

      if (mode === 'set') {
        const pkg = state.packages.find((p) => p.id === ids[0]);
        const blob = pkg ? await blobOf(pkg) : null;
        if (!blob) {
          logger.warn(t('cloud.backupMissingBlob', { name: pkg?.name || ids[0] }));
          view.toast(t('cloud.backupMissingBlob', { name: pkg?.name || ids[0] }));
          return { ok: false, reason: 'missing-blob' };
        }
        const set = safeSegment(setName || 'default', 'default');
        const setBase = objectKey(config.prefix, `sets/${set}`);
        /* 把「这包是不是增量补丁」这个**显式事实**一路传下去（审计 4b）：
         * - `openEntrySession` 的 `enforceCompleteSnapshot:true` 会在包内含
         *   `_delta_manifest.json` 时直接 throw（内容证据，改名字也躲不掉）；
         * - `uploadBackupSet` 的 `isDelta` 守卫再拦一次（显式声明 + 名字证据）。
         * 两层任一命中都不写对象、不写 index，绝不产出「看起来完整」的快照。 */
        let session;
        try {
          session = await openEntrySession(blob, {
            sourceName: pkg.name,
            isDelta: pkg?.metadata?.isDelta === true,
            enforceCompleteSnapshot: true,
          });
        } catch (err) {
          if (err?.code === 'delta-not-allowed') {
            const msg = t('cloud.deltaNotAllowedInSet');
            view.toast(msg);
            logger.warn(msg);
            return { ok: false, reason: 'delta-not-allowed' };
          }
          throw err;
        }
        try {
          const result = await uploadBackupSet({
            target,
            setBase,
            setName: set,
            entries: session.entries,
            sourceName: pkg.name,
            isDelta: pkg?.metadata?.isDelta === true,
            passphrase,
            retention,
            signal,
            requireSanitizedGuard,
            onProgress: (progress) => {
              const pct = 10 + Math.round((progress.done / Math.max(1, progress.total)) * 80);
              view.setProgress(pct, t('cloud.setUploading', {
                done: progress.done,
                total: progress.total,
                uploaded: progress.uploaded,
                reused: progress.reused,
              }));
            },
          });
          if (!result.ok) {
            const msg = result.code || result.message || 'backup-failed';
            view.toast(t('cloud.error', { msg }));
            logger.error(t('cloud.backupItemFailed', { name: pkg.name, msg }));
            return { ok: false, reason: msg };
          }
          const registry = await updateSetRegistry({
            target,
            prefix: config.prefix || '',
            setName: set,
            latest: result.snapshotKey,
            snapshotCount: result.entries,
          });
          if (!registry.ok) logger.warn(t('cloud.registryFailed', { msg: registry.code }));
          const summary = {
            set,
            uploaded: result.uploaded,
            deduped: result.deduped,
            reused: result.reused,
            encrypted: result.encrypted ? 1 : 0,
          };
          view.setProgress(100, t('cloud.setBackupDone', summary));
          view.toast(t('cloud.setBackupDone', summary));
          logger.info(t('cloud.setBackupDone', summary));
          return { ok: true, summary };
        } finally {
          await session.close();
        }
      }

      if (provider === 'webdav' && config.prefix && typeof target.ensureCollection === 'function') {
        const collection = await target.ensureCollection(`${config.prefix}/snapshots`);
        if (!collection.ok) {
          view.toast(t('cloud.error', { msg: collection.message || collection.code || 'mkcol-failed' }));
          return { ok: false, reason: collection.code || 'mkcol-failed' };
        }
      }

      let uploaded = 0;
      let skipped = 0;
      let failed = 0;
      let encryptedPackages = 0;
      /* 2026-11-18 修复（E2E W9 间歇假红背后的真 bug）：快照戳只到秒 ⇒ **同一秒内
         连续备份会用同一 base 互相覆盖**，用户静默丢快照（全量跑实测三连备只剩 1 份）。
         增量集路径早有防撞守卫（backup-set-runner.js:187-193 的 used.has 回退），full 路径
         此处补齐：秒级戳 + 4 位随机后缀；pruneFullSnapshots 按 manifest base 分组，
         与 base 长度无关，兼容。 */
      const stamp = `${timestampName()}-${Math.random().toString(36).slice(2, 6)}`;
      for (let i = 0; i < ids.length; i += 1) {
        if (signal?.aborted) break;
        const pkg = state.packages.find((p) => p.id === ids[i]);
        if (!pkg) { failed += 1; continue; }
        const blob = await blobOf(pkg);
        if (!blob) {
          failed += 1;
          logger.warn(t('cloud.backupMissingBlob', { name: pkg.name }));
          continue;
        }
        const base = `${stamp}-${String(i + 1).padStart(2, '0')}-${safeSegment(pkg.name.replace(/\.zip$/i, ''), 'pack')}`;
        const name = objectKey(config.prefix, `snapshots/${base}`);
        /* 上传前脱敏门禁的条目清单：与 entryCount 复用同一次 zip 清单读取。 */
        let entryCount = null;
        let entriesForGuard = null;
        try {
          const manifest = await readZipEntryManifest(blob);
          entryCount = manifest.length;
          if (requireSanitizedGuard) {
            entriesForGuard = manifest.map((entry) => ({ path: String(entry?.name || '') }));
          }
        } catch {
          entryCount = null;
          entriesForGuard = null;
        }
        const runner = createTransferRunner({
          target,
          passphrase,
          signal,
          requireSanitizedGuard,
          onProgress: (progress) => {
            if (progress.phase !== 'uploading') return;
            const pct = 15 + Math.round((progress.uploadedBytes / Math.max(1, progress.totalBytes)) * 80);
            view.setProgress(pct, t('cloud.uploadingChunk', {
              done: progress.uploadedChunks,
              total: progress.totalChunks,
            }));
          },
        });
        const result = await runner.upload({ blob, name, contentType: 'application/zip', entryCount, entriesForGuard });
        if (!result.ok) {
          failed += 1;
          logger.error(t('cloud.backupItemFailed', { name: pkg.name, msg: result.code || result.message }));
          continue;
        }
        if (result.encrypted) encryptedPackages += 1;
        if (result.skipped) skipped += 1;
        else uploaded += 1;
      }

      if (signal?.aborted) {
        view.setProgress(0, t('progress.aborted'));
        return { ok: false, aborted: true };
      }
      // 只有全部选中包都成功时才执行保留策略：失败时删旧快照会让用户两头落空。
      let prune = { ok: true, removed: [] };
      const succeeded = uploaded + skipped;
      if (failed === 0 && succeeded > 0) {
        prune = await pruneFullSnapshots({ target, prefix: config.prefix || '', keep: retention });
        if (!prune.ok) logger.warn(t('cloud.pruneSkipped', { msg: prune.code }));
      } else {
        logger.warn(t('cloud.pruneSkipped', { msg: 'backup-incomplete' }));
      }
      const summary = {
        uploaded,
        skipped,
        failed,
        encrypted: encryptedPackages,
        pruned: prune.removed?.length || 0,
      };
      view.setProgress(100, t('cloud.backupDone', summary));
      view.toast(t('cloud.backupDone', summary));
      logger.info(t('cloud.backupDone', summary));
      return { ok: failed === 0 && succeeded > 0, summary };
    } catch (error) {
      const msg = String(error?.message || error);
      logger.error(t('cloud.backupItemFailed', { name: 'backup', msg }));
      view.toast(t('cloud.error', { msg }));
      return { ok: false, reason: msg };
    } finally {
      state.busy = false;
    }
  }

  /** 云端产物入工作区：恢复后可直接走既有迁移 / 写回流程。 */
  async function importCloudPack({ name = 'cloud-pack.zip', blob } = {}) {
    if (!blob) {
      view.toast(t('cloud.error', { msg: 'empty' }));
      return;
    }
    let detectedLayout = 'unknown';
    let detectedHandle = '';
    try {
      const det = await detectLayout(blob);
      if (det?.layout) detectedLayout = det.layout;
      if (det?.handle) detectedHandle = det.handle;
    } catch { /* 由后续体检/规划处理 */ }
    const fileId = await saveFile({
      name,
      blob,
      size: blob.size,
      layout: detectedLayout,
      // 2026-11-14 改进：云端恢复的包是源包的字节级副本 ⇒ 落导入区（cloud-restore），
      // 用户可直接当源继续转换；旧 origin=converted 会把它放进导出区，与
      // 「备份集恢复 → 再走既有迁移流程」的既定流程相悖。
      origin: ORIGINS.CLOUD_RESTORE,
      metadata: { fromCloud: true, ...(detectedHandle ? { handle: detectedHandle } : {}) },
    });
    if (!fileId) {
      view.toast(t('cloud.error', { msg: 'storage-unavailable' }));
      return;
    }
    await syncPackages();
    view.toast(t('cloud.importedToWorkspace', { name }));
  }

  async function downloadSelected(ids) {
    const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!list.length) {
      view.toast(t('toast.selectPackFirst'));
      return;
    }
    const act = recordActivity({
      type: 'download',
      label: t('taskq.labelDownload', { n: list.length }),
    });
    let count = 0;
    let lastName = '';
    const missing = [];
    const toDelete = [];
    try {
      for (let i = 0; i < list.length; i += 1) {
        const id = list[i];
        const pkg = pkgById(id);
        if (!pkg) { missing.push(String(id)); continue; }
        const blob = await blobOf(pkg);
        if (!blob || !blob.size) { missing.push(pkg.name || String(id)); continue; }
        downloadBlob(blob, pkg.name);
        count += 1;
        lastName = pkg.name;
        act.update((count / Math.max(1, list.length)) * 100, pkg.name);
        logger.info(t('toast.downloaded', { name: pkg.name }));
        if (settings.deleteAfterExport) toDelete.push(id);
        // 多包连续下载时错开 250ms，避免浏览器把第 2 个起的下载当作弹窗拦截
        if (list.length > 1 && i < list.length - 1) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      if (count === 0) {
        throw new Error(t('toast.downloadMissingBlob', { names: missing.join(', ') || '-' }));
      }
      if (toDelete.length) {
        // 延迟 2.5s 再清理 OPFS/IDB 底层文件，避免浏览器尚未打开下载流即被删除导致 0B/中断
        setTimeout(async () => {
          for (const delId of toDelete) {
            try { await deleteFile(delId); } catch { /* 已不存在 */ }
          }
          try { await syncPackages(); } catch { /* 页面可能已卸载 */ }
        }, 2500);
      }
      act.done(lastName);
      if (missing.length) {
        const warnMsg = t('toast.downloadPartialMissing', { ok: count, miss: missing.length });
        logger.warn(warnMsg);
        view.toast(warnMsg);
      } else {
        view.toast(t('toast.downloadStarted'));
      }
    } catch (err) {
      act.fail(err);
      logger.warn(t('toast.downloadFailed', { msg: err?.message || err }));
    }
  }

  async function copyBack(ids) {
    const act = recordActivity({
      type: 'copyback',
      label: t('taskq.labelCopyback', { n: ids.length }),
    });
    let count = 0;
    try {
      for (const id of ids) {
        const pkg = pkgById(id);
        const blob = await blobOf(pkg);
        if (!blob) continue;
        const plan = copyBackRecord(pkg);
        await saveFile({
          ...plan,
          size: blob.size, blob,
        });
        count += 1;
        act.update((count / Math.max(1, ids.length)) * 100, pkg.name);
      }
      await syncPackages();
      act.done();
      view.toast(t('toast.copiedBackCount', { n: count }));
    } catch (err) {
      act.fail(err);
      throw err;
    }
  }

  async function deleteSelected(ids) {
    if (!ids.length) { view.toast(t('toast.selectDeleteFirst')); return; }
    const ok = await confirmDialog(t('modal.confirmDelete', { n: ids.length }));
    if (!ok) return;
    const failed = await removePackages(ids);
    /* G-20 失败不静默：有真实 IO 失败时如实提示，不再无条件报「已删除」。 */
    if (failed.length) view.toast(t('toast.deleteFailedPartial', { n: failed.length }));
    else view.toast(t('toast.deleted'));
  }

  /** 无二次确认的删除（供「丢弃成功项」等已确认动作复用）。
   *  返回值：删除失败的 id 数组（全成功为空数组）。
   *  2026-11-18（G-20）：不再吞删除异常——db.deleteFile 对「记录不存在」本就不抛
   *  （IndexedDB delete 缺键即成功），旧写法的空 catch 只会吃真故障（配额/事务/连接失效）；
   *  且失败项不再清缓存，避免包从 UI「假消失」。 */
  async function removePackages(ids) {
    const failed = [];
    for (const id of ids) {
      try {
        await deleteFile(id);
      } catch (err) {
        failed.push(id);
        logger.warn(t('log.deleteFailed', { id, msg: err?.message || String(err) }));
        continue;
      }
      state.nodesById.delete(id);
      state.layoutById.delete(id);
      for (const key of [...packageGitCache.keys()]) {
        if (key.startsWith(`${id}|`)) packageGitCache.delete(key);
      }
    }
    await syncPackages();
    return failed;
  }

  /** 分卷组归属键：同 splitId 的 part 算一组（单选时视为一个包）；普通包各自独立。 */
  function splitGroupKeyOf(p) {
    const meta = p?.metadata || {};
    return meta.isSplitPart && meta.splitId ? `split:${meta.splitId}` : `pkg:${p?.id}`;
  }

  async function restoreSelected(ids) {
    if (!host.isPlugin) { view.toast(t('toast.pluginOnlyRestore')); return; }
    /* 控制器层能力门禁（三态，D-22）：
     * - `bulkRestore` 有 ⇒ 走整包写入（当前仅 Luker）；
     * - 否则若 `itemRestore` 有 ⇒ 走 ST 分项回灌（逐类目调原生端点）；
     * - 两者都没有 ⇒ 才提示不可恢复（TT / PT）。
     * 这里**不能**再用二元 `supported` 直接拒绝：那会把 ST 的分项能力一起否掉，
     * 正是审计 §A1/§A2 判定「严重低估 ST 真实能力」的根因。 */
    const matrix = hostRestoreMatrix(host.platform);
    const canBulk = matrix.bulkRestore === true;
    const canItem = matrix.itemRestore === true;
    if (!canBulk && !canItem) {
      const hostNoteKey = `kb.host.${host.platform}.notes`;
      const hostNote = t(hostNoteKey);
      const fallback = matrix.reasonKey ? t(matrix.reasonKey) : t('restore.incompatible.needConvert');
      view.toast(hostNote && hostNote !== hostNoteKey ? hostNote : fallback);
      return;
    }
    const targets = ids.map(pkgById).filter((p) => p && p.zone === 'export');
    if (!targets.length) { view.toast(t('toast.selectExportPack')); return; }
    /* 兼容拦截：整批必须先全部兼容，任一不兼容就整体拒绝，不静默跳过单个。 */
    for (const p of targets) {
      const layout = p.declaredLayout || p.metadata?.layout || '';
      const verdict = canRestoreLayout(host.platform, layout);
      if (!verdict.ok) {
        const reasonKey = (!layout || layout === 'unknown')
          ? 'restore.incompatible.unknownLayout'
          : (verdict.reasonKey || 'restore.incompatible.needConvert');
        view.toast(t(reasonKey));
        return;
      }
      /* 同族不同宿主（st↔luker / tt↔pt）：结构能落，语义未必等价。
         按审计 C-1 要求必须先让用户确认，而不是静默放行（旧实现的「同族直接放行」）。 */
      const confirm = needsSameFamilyConfirmation(host.platform, layout);
      if (confirm.required) {
        const proceed = await confirmDialog(t(confirm.reasonKey));
        if (!proceed) return 'aborted';
      }
    }
    /* 单选：分卷组整组算一个。metadata 无 splitId 时异步读包内清单兜底；
       读取失败退化为单个包处理（不假成功），由分组判定拒绝多余项。 */
    if (targets.length > 1) {
      for (const p of targets) {
        const meta = p.metadata || {};
        if (meta.isSplitPart && meta.splitId) continue;
        try {
          const m = await readSplitManifest(await blobOf(p));
          if (m && m.splitId) {
            Object.assign(meta, {
              isSplitPart: true,
              splitId: m.splitId,
              ...(m.partIndex != null ? { partIndex: m.partIndex } : {}),
              ...(m.partTotal != null ? { partTotal: m.partTotal } : {}),
            });
          }
        } catch { /* 读不到退化为单个包处理，不假成功 */ }
      }
    }
    const groups = new Set(targets.map(splitGroupKeyOf));
    if (groups.size > 1) { view.toast(t('restore.incompatible.multiSelect')); return; }
    if (settings.trafficPrompt) {
      const proceed = await askTraffic();
      if (!proceed) return 'aborted';
    }
    return restoreSelectedConfirmed(targets);
  }

  async function restoreSelectedConfirmed(targets) {
    const baseConfirmMsg = targets.length > 1
      ? t('modal.confirmRestoreMany', { n: targets.length })
      : t('modal.confirmRestore', { name: targets[0].name });
    const confirmMatrix = hostRestoreMatrix(host.platform);
    const stLimitNote = (!confirmMatrix.bulkRestore && confirmMatrix.itemRestore)
      ? t('kb.host.st.notes')
      : '';
    const confirmMsg = (stLimitNote && stLimitNote !== 'kb.host.st.notes')
      ? `${baseConfirmMsg}\n\n${stLimitNote}`
      : baseConfirmMsg;
    const ok = await confirmDialog(confirmMsg);
    if (!ok) return;
    if (state.busy) return;
    state.busy = true;
    const results = [];
    const restoredManifests = [];
    const record = { startedAt: Date.now(), total: targets.length, done: 0, results };
    persistRestoreProgress(record);
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (restoreCancelRequested) {
          logger.warn(t('taskq.abortedToast'));
          // 红队修复：取消时剩余未处理的包计为 skipped，避免报告只覆盖已完成部分、进度误报 100%。
          for (let j = i; j < targets.length; j += 1) {
            results.push({
              id: targets[j].id,
              name: targets[j].name,
              status: 'skipped',
              message: t('lan.err.cancelled'),
              note: '',
            });
          }
          record.done = i;
          persistRestoreProgress(record);
          break;
        }
        const pkg = targets[i];
        const row = { id: pkg.id, name: pkg.name, status: 'failed', message: '', note: '' };
        view.setProgress(Math.round((i / targets.length) * 90) + 5, t('progress.restoring'));
        try {
          const blob = await blobOf(pkg);
          if (!blob) throw new Error(t('toast.selectExportPack'));
          /* 跨引擎 / 跨实例的裸 SQL 转储会撞目标主键：先剔除，走标准便携恢复。 */
          const sane = await sanitizeEngineDumpForRestore(blob, {
            onProgress: (done, total) => {
              if (total > 0) view.setProgress(Math.round((i / targets.length) * 90) + 5 + Math.round((done / total) * 3), t('progress.restoring'));
            },
          });
          if (sane.reason === 'engine-only') {
            row.status = 'skipped';
            row.message = t('restore.engineOnly');
            logger.warn(t('log.restoreFailed', { msg: row.message }));
            results.push(row);
            record.done = i + 1;
            persistRestoreProgress(record);
            continue;
          }
          if (sane.changed) {
            row.note = t('restore.engineStripped', { files: sane.stripped.join(', ') });
            logger.warn(row.note);
          }
          // 增量补丁包探测：所有宿主统一走前端「基准包 + 补丁合并」（mergeArchivesUnified），不再区分 Luker 与非 Luker。
          const DELTA_NO_BASE = t('restore.deltaNoBase');
          const DELTA_MERGE_FAILED = t('restore.deltaMergeFailed');
          const deltaManifest = await detectDeltaArchive(sane.blob);
          let uploadBlob = sane.blob;
          if (deltaManifest) {
            // 基准包 = 同 target 最新入库的完整包：排除 delta 来源与当前包自身。
            const targetLayout = String(pkg.declaredLayout || '');
            const candidates = (await listStoredFiles())
              .filter((r) => r.id !== pkg.id && r.origin !== ORIGINS.DELTA
                && (!targetLayout || r.layout === targetLayout))
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            let baseBlob = null;
            for (const candidate of candidates) {
              const rec = await getFile(candidate.id);
              if (rec?.blob) { baseBlob = rec.blob; break; }
            }
            if (baseBlob) {
              try {
                const merged = await incrementalMergeArchives(baseBlob, sane.blob, {
                  onProgress: (done, total) => {
                    if (total > 0) view.setProgress(Math.round((i / targets.length) * 90) + 5 + Math.round((done / total) * 3), t('progress.restoring'));
                  },
                });
                uploadBlob = merged.resultBlob;
                row.note = t('restore.deltaApplied', { n: merged.updatedCount });
                logger.info(row.note);
              } catch (mergeErr) {
                const msg = `${DELTA_MERGE_FAILED}：${mergeErr?.message || String(mergeErr)}`;
                view.toast(msg);
                logger.warn(msg);
              }
            } else {
              view.toast(DELTA_NO_BASE);
              row.note = DELTA_NO_BASE;
              logger.warn(DELTA_NO_BASE);
            }
          }
          /* 写入分支（三态，D-22）：
           * 1. Luker 有整包端点 ⇒ `restoreToLuker()`；
           * 2. 其余宿主若有整包能力 ⇒ `restoreToHost()`（带布局隔离校验）；
           * 3. 无整包但有**分项**能力（ST）⇒ `restoreStItemsToHost()` 逐类目回灌。
           * 绝不再把 ST 直接丢进 `restoreToHost()`：那两个候选端点在 ST 恒 404，
           * 只会把「宿主没有整包端点」误报成「恢复失败」（审计 §A2 矛盾 ②）。 */
          const pkgLayout = String(pkg.declaredLayout || pkg.metadata?.layout || '');
          const pkgMatrix = hostRestoreMatrix(host.platform);
          let result;
          if ((host.platform === 'luker' || host.platform === 'pl')) {
            result = await restoreToLuker(uploadBlob, {});
          } else if (pkgMatrix.bulkRestore) {
            result = await restoreToHost(uploadBlob, {
              mode: 'merge',
              platform: host.platform,
              layout: pkgLayout,
              confirmSameFamily: true, // 上游 restoreSelected 已做过二次确认
            });
          } else if (pkgMatrix.itemRestore) {
            const itemRun = await restoreStItemsToHost(uploadBlob, {
              layout: pkgLayout || hostLayoutCode(host.platform),
              // 取消入口与整包链路共用 `cancelRestoreInFlight()`（host-bridge 内部单例），
              // 不再自建第二个控制器，避免「两个取消按钮各取消一半」的割裂状态。
              onProgress: (p) => {
                const base = Math.round((i / targets.length) * 90) + 5;
                const span = Math.max(1, Math.round(90 / Math.max(1, targets.length)));
                const frac = p.total > 0 ? p.done / p.total : 0;
                view.setProgress(
                  Math.min(95, base + Math.round(frac * span)),
                  t('progress.restoring'),
                );
              },
            });
            const rep = itemRun.report;
            /* 文案只用既有 i18n 键组合（本文件受 i18n 守卫约束，不得新增中文硬编码）：
               `queue.restoreSummary` = "完成 {done}/{total}"，语义正好覆盖「写入 vs 总数」。 */
            const summaryNote = t('queue.restoreSummary', {
              done: rep.counts.restored,
              total: rep.counts.restored + rep.counts.skipped + rep.counts.failed,
            });
            const stExcludedNote = rep.counts.skipped > 0 ? t('kb.chart.hosts.point.stExcluded') : '';
            row.note = (stExcludedNote && stExcludedNote !== 'kb.chart.hosts.point.stExcluded')
              ? `${summaryNote} | ${stExcludedNote}`
              : summaryNote;
            if (rep.counts.skipped > 0 && stExcludedNote && stExcludedNote !== 'kb.chart.hosts.point.stExcluded') {
              logger.warn(`[restore] ${pkg.name}: ${stExcludedNote}`);
              view.toast(stExcludedNote);
            }
            if (rep.counts.failed > 0) {
              // 有失败就必须让用户看得见是哪些、为什么（G-20「失败不静默」）。
              row.status = rep.counts.restored > 0 ? 'ok' : 'failed';
              row.message = rep.failed.slice(0, 5)
                .map((f) => `${f.path || f.endpoint}: ${f.error || f.reason}`)
                .join('；');
              logger.warn(`[restore] ${pkg.name} 分项回灌部分失败：${row.message}`);
            }
            result = {
              success: itemRun.ok,
              itemRestore: true,
              restoredCount: rep.counts.restored,
              skippedCount: rep.counts.skipped,
              failedCount: rep.counts.failed,
              nothingRestored: rep.counts.restored === 0 && rep.counts.failed === 0,
            };
          } else {
            throw new Error(matrixReasonText(pkgMatrix));
          }
          if (result && result.nothingRestored) throw new Error(t('error.nothingRestored'));
          try { await importRestoredChatsIntoLibrary(uploadBlob); } catch { /* 纯库模式可选 */ }
          row.status = 'ok';
          logger.info(t('log.restored', { name: pkg.name }));
          try {
            const m = (pkg.extManifest && pkg.extManifest.length)
              ? pkg.extManifest
              : await readPackageExtensionManifest(uploadBlob).catch(() => []);
            if (Array.isArray(m) && m.length) restoredManifests.push(...m);
          } catch { /* 清单读取容错 */ }
        } catch (err) {
          row.message = err?.message || String(err);
          logger.error(t('log.restoreFailed', { msg: row.message }));
        }
        results.push(row);
        record.done = i + 1;
        persistRestoreProgress(record);
      }
    } finally {
      state.busy = false;
    }
    const okCount = results.filter((r) => r.status === 'ok').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    const skippedCount = results.filter((r) => r.status === 'skipped').length;
    // 红队修复：取消后不得报 100%「恢复完成」；按已完成数/总数如实呈现。
    const cancelled = restoreCancelRequested || skippedCount > 0;
    if (cancelled) {
      // 用现成 i18n key（queue.restoreAborted / queue.restoreSummary），避免裸 key 文案。
      const doneMsg = t('queue.restoreAborted', { done: okCount, total: targets.length });
      view.setProgress(Math.round((okCount / Math.max(1, targets.length)) * 100), t('queue.restoreSummary', { done: okCount, total: targets.length }));
      view.toast(doneMsg);
    } else {
      view.setProgress(failed ? 0 : 100, failed ? t('progress.restoreFailed') : t('progress.restoreDone'));
      if (!failed) view.toast(t('toast.restoreDone'));
    }
    view.showRestoreReport(results, {
      onKeepPartial: () => { persistRestoreProgress({ ...record, finishedAt: Date.now() }); },
      onDiscardPartial: async () => {
        const doneIds = results.filter((r) => r.status === 'ok').map((r) => r.id);
        if (doneIds.length) await removePackages(doneIds);
        persistRestoreProgress({ ...record, finishedAt: Date.now(), discarded: true });
      },
      onRefresh: () => { if (typeof window !== 'undefined') window.location.reload(); },
    });
    // 自动按清单安装扩展：若存在清单且开关未关闭，支持全自动下载或提示安装
    const autoInstallMode = settings.autoInstallManifestAfterUpload || 'prompt';
    if (failed === 0 && restoredManifests.length > 0 && autoInstallMode !== 'off') {
      if (settings.autoRefreshAfterUpload && typeof window !== 'undefined') {
        try {
          sessionStorage.setItem('stpt.pendingManifestInstall', JSON.stringify({
            items: restoredManifests,
            auto: autoInstallMode === 'auto',
          }));
        } catch { /* 忽略 */ }
      } else {
        setTimeout(() => {
          view.openExtensionManager(restoredManifests, { autoInstall: autoInstallMode === 'auto' });
        }, 500);
      }
    }
    // 自动刷新默认关闭；仅无失败且设置显式打开时执行，避免挡住失败报告。
    if (settings.autoRefreshAfterUpload && failed === 0 && typeof window !== 'undefined') {
      setTimeout(() => window.location.reload(), 800);
    }
  }

  const RESTORE_PROGRESS_KEY = 'stpt.restoreProgress';
  function persistRestoreProgress(record) {
    try { localStorage.setItem(RESTORE_PROGRESS_KEY, JSON.stringify(record)); } catch { /* 隐私模式 */ }
  }

  /**
   * 工作台「从宿主拉取」：顺序为 **流量警告 → 原生操作指引 → 打开原生界面**。
   * 原生入口不可用时如实回退插件侧拉取（PT 走它自己的归档端点）。
   */
  async function fetchFromHost() {
    if (!host.isPlugin) { view.toast(t('toast.webNoHost')); return; }
    if (state.busy) return;

    await beginHostPull({
      trafficPrompt: settings.trafficPrompt,
      nativePullNotice: settings.nativePullNotice !== false,
      confirmTraffic: askTraffic,
      showNativeNotice: () => alertDialog(t('toast.nativePickCategories')),
      openNativeUi: () => openNativeBackupUi(host.platform),
      isBusy: () => isNativeExportBusy(host.platform),
      notifyBusy: () => notifyHostExportBusy(false),
      onOpened: () => logger.info(t('log.nativeUiOpened')),
      onMissing: () => logger.warn(t('log.nativeUiMissing')),
      fallbackPull: async () => {
        if (host.platform === 'pt') { await pullFromPt(); return; }
        await pullFromHost(FULL_SELECTION, false);
      },
    });
  }

  /** 流量确认是回调式弹窗；包成 Promise 以便按顺序编排。取消必须能 settle。 */
  function askTraffic() {
    return new Promise((resolve) => {
      view.confirmTraffic(() => resolve(true), {
        enabled: true,
        onCancel: () => resolve(false),
        onNever: () => {
          settings.trafficPrompt = false;
          saveSettings(settings);
          // 红队修复：onNever 单独触发（未按继续/取消就关闭弹窗）时兜底 settle 为 false。
          // onNever 与 onConfirm 在同一同步点击栈内顺序触发（见 openTrafficModal），
          // 故延迟到微任务；正常「不再显示 + 继续」由 resolve(true) 先行 settle，不受影响。
          queueMicrotask(() => resolve(false));
        },
      });
    });
  }

  /** 宿主原生导出优先：提示并放弃插件侧拉取。 */
  function notifyHostExportBusy(fromNativeUi) {
    logger.warn(t('log.nativeExportWins'));
    if (fromNativeUi && hostToast(t('toast.hostExportBusy'))) return;
    view.toast(t('toast.hostExportBusy'));
  }

  /** 原生界面里注入的「从宿主拉取」按钮：流量确认 → 读勾选 → 关面板 → 拉取。 */
  async function pullFromNativeUi() {
    if (state.busy) return;
    if (host.platform === 'pt') {
      await beginNativePull({
        trafficPrompt: settings.trafficPrompt,
        confirmTraffic: askTraffic,
        readSelection: () => readPtExportOptions() || { moduleIds: [], includeSecrets: false },
        closeNativeUi: () => closeNativeBackupUi('pt'),
        isBusy: () => isNativeExportBusy('pt'),
        notifyBusy: () => notifyHostExportBusy(true),
        pull: (options) => pullFromPt(options),
      });
      return;
    }

    await beginNativePull({
      trafficPrompt: settings.trafficPrompt,
      confirmTraffic: askTraffic,
      readSelection: () => readNativeBackupSelection() || FULL_SELECTION,
      closeNativeUi: () => closeNativeBackupUi(host.platform),
      isBusy: () => isNativeExportBusy(host.platform),
      notifyBusy: () => notifyHostExportBusy(true),
      pull: async (selection) => {
        const keys = Object.keys(selection).filter((key) => selection[key]);
        logger.info(t('log.nativeSelection', { keys: keys.join(',') || '-' }));
        await pullFromHost(selection, true);
      },
    });
  }
  nativePullHook = pullFromNativeUi;

  /** PureTavern：原生数据管理面板的模块勾选 → 原生归档端点 → 入库。 */
  async function pullFromPt(options, { autoFlow = false } = {}) {
    if (state.busy) return false;
    state.busy = true;
    const pullStart = performance.now();
    const ac = new AbortController();
    activePullAbort = ac;
    try {
      const id = `pkg-${Date.now()}`;
      const opts = options || readPtExportOptions() || { moduleIds: [], includeSecrets: false };
      logger.info(t('log.nativeSelection', { keys: opts.moduleIds.join(',') || '-' }));
      view.setProgress(5, t('progress.hostRequest'));
      const blob = await fetchPtBackup(opts, {
        signal: ac.signal,
        onPhase: (phase, received, total, _opfsName, bps) => {
          if (phase === 'host-generating') view.setProgress(12, t('progress.hostPacking'));
          else if (phase === 'transferring') {
            const pct = total > 0 ? 15 + Math.round((received / total) * 20) : 20;
            const speed = bps > 0 ? `${(bps / 1048576).toFixed(1)} MB/s` : '—';
            view.setProgress(pct, t('progress.receiving', { size: (received / 1048576).toFixed(1), speed }));
          }
        },
      });
      await commitPulledPack({
        id,
        name: `PureTavern_host-export_${Date.now()}.zip`,
        blob,
        size: blob.size || 0,
        opfsName: null,
        opfsDir: null,
        fromNativeUi: true,
        pullStart,
        autoFlow,
      });
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') {
        logger.warn(t('log.hostPullCancelled'));
        view.setProgress(0, t('progress.hostPullCancelled'));
      } else {
        logger.error(t('log.hostFetchFailed', { msg: err.message }));
        view.setProgress(0, t('progress.hostFetchFailed'));
      }
      return false;
    } finally {
      if (activePullAbort === ac) activePullAbort = null;
      state.busy = false;
    }
  }

  /**
   * 读取并缓存备份计划（`backups` store，DB_VERSION 3）。
   *
   * 不做轮询：只在启动、计划增删改、以及 runner 每轮 tick 前刷新。
   * 无 IndexedDB（Node / 隐私模式）⇒ `listBackupPlans()` 返回 `[]`，这里等同「无计划」，
   * 不会因此注册空定时器。
   *
   * @returns {Promise<Array<object>>}
   */
  async function refreshBackupPlans() {
    try {
      const rows = await listBackupPlans();
      state.backupPlans = Array.isArray(rows) ? rows : [];
    } catch (err) {
      // 读不到就维持上一次快照，并如实告警——绝不静默变成「没有计划」。
      logger.warn(t('log.workspaceReadFailed', { msg: err?.message || err }));
    }
    return state.backupPlans;
  }

  /** 当前**启用**的备份计划（多个时取 nextRunAt 最早的）。 */
  function activeBackupPlan() {
    const enabled = state.backupPlans.filter((plan) => plan && plan.enabled === true);
    if (!enabled.length) return null;
    return enabled.slice().sort(
      (a, b) => (Number(a.nextRunAt) || 0) - (Number(b.nextRunAt) || 0),
    )[0];
  }

  /**
   * 当前生效的「丢弃前缀」。
   *
   * 这是审计缺口「按偏好修剪」的核心接线点：此前 `index.js:1661` 把
   * `['backups/', 'user/']` 写死，用户既关不掉也没法改成「连 backups/ 一起备份」。
   * 现在默认值仍是 `DEFAULT_DROP_PREFIXES`（行为零变化），但一旦存在启用的计划，
   * 就按计划的 `prune.dropPrefixes` 走，并强制剔除与 `PROTECTED_PREFIXES` 冲突的项
   * （保护优先，由 `resolveDropPrefixes()` 统一裁决，不在这里另写一套判据）。
   *
   * @returns {string[]} 可安全下发给 `applyPullDefaults` 的前缀列表
   */
  function resolveActiveDropPrefixes() {
    const plan = activeBackupPlan();
    const raw = plan?.prune?.dropPrefixes;
    if (!plan || !Array.isArray(raw) || !raw.length) return [...DEFAULT_DROP_PREFIXES];
    const { prefixes } = resolveDropPrefixes(raw);
    return prefixes.length ? prefixes : [...DEFAULT_DROP_PREFIXES];
  }

  /** 硬保护前缀（永不参与丢弃）——供视图与测试断言同一份事实。 */
  function protectedPrunePrefixes() {
    return [...PROTECTED_PREFIXES];
  }

  /**
   * 计划执行入口（注入给 `createBackupPlanRunner`）。
   *
   * 与手动「一键自动备份」共用同一条 `autoBackup()` 管线（不新建第二条流程），
   * 区别只在于：修剪前缀来自计划、目标平台来自计划、云端参数来自计划。
   * 返回 `autoBackup()` 的状态字符串，由 runner 判定成功与否（`isExecutionSuccess`）。
   *
   * @param {object} plan 已归一化的计划
   */
  async function executeBackupPlan(plan) {
    if (!plan || typeof plan !== 'object') return 'failed';
    const cloud = plan.cloud || {};
    const target = plan.target || {};
    const status = await autoBackup({
      provider: cloud.provider || 's3',
      config: cloud.config || {},
      mode: cloud.mode || 'full',
      setName: cloud.setName || 'default',
      retention: cloud.retention || 10,
      plan,
    });
    return status;
  }

  /** 计划执行后的状态回报：写回 `lastRunAt`/`nextRunAt`/`lastResult` 并落盘。 */
  async function persistPlanResult(plan, result) {
    if (!plan || !plan.id) return;
    const next = normalizeBackupPlan({
      ...plan,
      lastRunAt: result?.at || Date.now(),
      lastResult: {
        status: result?.status === 'success' ? 'success' : 'failed',
        at: result?.at || Date.now(),
        reason: result?.reason || '',
      },
    }, Date.now);
    try {
      await saveBackupPlan(next);
    } catch (err) {
      logger.warn(`[backup-plan] 保存计划结果失败: ${err?.message || err}`);
    }
    await refreshBackupPlans();
  }

  /**
   * 拉取落库的公共尾段：入库 → 同步 → 设为活动包 → 完成提示。
   * @param {{id: string, name: string, blob?: Blob, opfsName?: string|null, opfsDir?: string|null, size: number, fromNativeUi: boolean, pullStart: number}} pack
   */
  async function commitPulledPack({ id, name, blob, opfsName, opfsDir, size, fromNativeUi, pullStart, autoFlow = false }) {
    const storeStart = performance.now();
    // 红队修复：saveFile 在存储不可用时返回 null；此前无视为入库成功，进度与提示均虚报。
    const saved = await saveFile({
      id, name, size, blob: opfsName ? null : namedBlob(blob, name),
      opfsName, opfsDir,
      layout: hostLayoutCode(host.platform), role: 'source',
      origin: ORIGINS.HOST_EXPORT,
      metadata: { fetchedAt: Date.now(), ...(autoFlow ? { autoFlow: 'pull' } : {}) },
    });
    if (!saved) {
      logger.error(t('log.hostFetchFailed', { msg: `${name}: saveFile 返回 null` }));
      view.toast(t('toast.privateUploadFailed'));
      throw new Error(t('log.hostFetchFailed', { msg: 'saveFile returned null' }));
    }
    logger.info(t('log.packStored', {
      target: opfsName ? `OPFS ${opfsDir}/${opfsName}` : 'IndexedDB',
      ms: Math.round(performance.now() - storeStart),
    }));
    state.layoutById.set(id, hostLayoutCode(host.platform));
    await syncPackages();
    await ensurePlan(id);
    /* 拉取完成后的默认不勾选（只在插件侧）：备份快照 + 原生资产。
     *
     * 2026-12-06 改造（审计「按偏好修剪」缺口）：前缀**不再硬编码**，改为
     * `resolveActiveDropPrefixes()` 从当前生效的备份计划取 `prune.dropPrefixes`；
     * 没有任何启用计划时回落到 `DEFAULT_DROP_PREFIXES`（= 原 `['backups/','user/']`），
     * 保证既有行为零变化（不静默改变语义）。
     *
     * 硬保护 `PROTECTED_PREFIXES`（chats/characters/worlds/group chats/）依旧不可取消，
     * 由视图 `applyPullDefaults` 与 `resolveDropPrefixes()` 双重兜底。 */
    view.applyPullDefaults?.(id, resolveActiveDropPrefixes());
    Object.assign(settings, loadSettings());
    view.applySettings?.(settings);
    view.setActivePackage(id);
    view.setProgress(100, t('progress.hostFetched'));
    // 原生界面触发时优先用宿主 toast；宿主没有 toastr（如 PureTavern）则回退插件内提示
    if (!fromNativeUi || !hostToast(t('toast.nativePullDone'))) view.toast(t('toast.hostFetched'));
    logger.success(t('log.hostPullDone', {
      sec: (Math.round(performance.now() - pullStart) / 1000).toFixed(1),
      size: (size / 1048576).toFixed(1),
    }));
  }

  /**
   * @param {Record<string, boolean>} selection 端点类目布尔（含宿主端新增的 backups 键）
   * @param {boolean} fromNativeUi 是否由原生界面按钮触发（完成时用宿主原生 toast）
   */
  async function pullFromHost(selection, fromNativeUi, { autoFlow = false } = {}) {
    logger.debug(`[pull] start host pull fromNativeUi=${!!fromNativeUi} autoFlow=${!!autoFlow} selection=${JSON.stringify(selection || {})}`);
    if (state.busy) return false;
    state.busy = true;
    const pullStart = performance.now();
    const ac = new AbortController();
    activePullAbort = ac;
    try {
      const id = `pkg-${Date.now()}`;
      view.setProgress(5, t('progress.hostRequest'));
      const fetched = await fetchHostBackup(host.platform, selection, {
        taskId: id,
        opfsDirName: 'packages',
        signal: ac.signal,
        onPhase: (phase, received, total, _opfsName, bps) => {
          if (phase === 'host-generating') view.setProgress(12, t('progress.hostPacking'));
          else if (phase === 'transferring') {
            const pct = total > 0 ? 15 + Math.round((received / total) * 20) : 20;
            const speed = bps > 0 ? `${(bps / 1048576).toFixed(1)} MB/s` : '—';
            view.setProgress(pct, t('progress.receiving', { size: (received / 1048576).toFixed(1), speed }));
          }
        },
      });

      const packSize = fetched?.size || 0;

      const name = `${HOST_LABEL[host.platform] || 'Host'}_host-export_${Date.now()}.zip`;
      await commitPulledPack({
        id,
        name,
        blob: fetched,
        size: packSize,
        opfsName: fetched?.kind === 'opfs' ? fetched.name : null,
        opfsDir: fetched?.kind === 'opfs' ? (fetched.dir || 'packages') : null,
        fromNativeUi,
        pullStart,
        autoFlow,
      });
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') {
        logger.warn(t('log.hostPullCancelled'));
        view.setProgress(0, t('progress.hostPullCancelled'));
      } else {
        logger.error(t('log.hostFetchFailed', { msg: err.message }));
        view.setProgress(0, t('progress.hostFetchFailed'));
      }
      return false;
    } finally {
      if (activePullAbort === ac) activePullAbort = null;
      state.busy = false;
    }
  }

  /**
   * 转换前分卷齐套预检（2026-12-05）。
   *
   * 手机导出的 `part1` 单包走到 ~45% 才炸、只弹「转换失败，详见日志」——
   * 根因是缺卷直到解压中途才暴露。这里在入队前就给出**明确缺哪几卷**，
   * 并允许用户按策略处理：弹窗确认后仍可强行继续（缺卷也可能是用户有意只导部分）。
   *
   * @param {Array<object>} packages 本次要转换的包
   * @returns {Promise<{ok:boolean, cancelled:boolean, inspections:Map<string,object>}>}
   *   `ok:false` 表示缺卷且用户选择不继续。
   */
  async function preflightSplitCompleteness(packages) {
    const inspections = new Map();
    const list = Array.isArray(packages) ? packages : [];
    const missing = [];
    for (const pkg of list) {
      if (!pkg) continue;
      let inspection = null;
      try {
        inspection = inspectSplitCompleteness(pkg, state.packages);
      } catch (err) {
        /* 预检自身异常绝不阻断转换：宁可不拦，也不能把能转的包拦住。 */
        logger.warn(t('log.preflightSkipped', { msg: err?.message || err }));
        continue;
      }
      inspections.set(pkg.id, inspection);
      /* 只拦有硬证据的缺卷：complete === false 由模块保证「仅 part1 + 卷数未知」不误伤。 */
      if (inspection && inspection.complete === false) missing.push({ pkg, inspection });
    }
    if (!missing.length) return { ok: true, cancelled: false, inspections };

    const lines = missing.map(({ pkg, inspection }) => {
      const parts = Array.isArray(inspection.missingParts) ? inspection.missingParts.join('、') : '';
      const total = inspection.partTotal ? ` / ${inspection.partTotal}` : '';
      return `${pkg.name}：${t('taskq.preflightMissingBody', { missing: parts, total: total.trim() || '?' })}`;
    });
    for (const line of lines) logger.error(t('log.convertFailed', { msg: line }));

    /* 允许继续：缺卷不是「绝对不可转」，用户可能只想先转在场部分。 */
    const proceed = await new Promise((resolve) => {
      try {
        view.openModal(
          t('taskq.preflightMissingTitle'),
          `${lines.join('\n')}\n\n${t('taskq.preflightMissingConfirm')}`,
          [],
          [
            { label: t('action.cancel'), onClick: () => { view.closeModal(); resolve(false); } },
            { label: t('taskq.preflightContinue'), primary: true, onClick: () => { view.closeModal(); resolve(true); } },
          ],
        );
      } catch {
        /* 形态不支持模态（如教程态）：按「不继续」处理并已在日志写明原因。 */
        resolve(false);
      }
    });
    if (!proceed) {
      view.toast(t('taskq.preflightMissingToast'));
      return { ok: false, cancelled: true, inspections };
    }
    return { ok: true, cancelled: false, inspections };
  }

  /**
   * 把异常归类成队列可直接渲染的结构化字段。
   *
   * 只写 `job`，不替用户决定「要不要重试」；`entryName` / `stage` 来自
   * `conversion-runner` 与 `worker-client` 的透传上下文。
   *
   * @param {unknown} err 原始异常
   * @param {string} stage 任务阶段（见 TASK_STAGES）
   * @param {object} [context] `{ entryName, splitInspection, correlationId }`
   * @returns {{errorStage:string,errorCode:string,errorReason:string,errorHint:string,errorEntry:string,errorDetail:string,errorHelpTopic:string,errorDocSlug:string,errorSuggestLog:boolean,errorCorrelationId:string}}
   */
  function diagnoseJobError(err, stage = TASK_STAGES.UNKNOWN, context = {}) {
    const diag = classifyTaskError(err, stage, context);
    return {
      errorStage: String(diag?.stage || stage || ''),
      errorCode: String(diag?.code || ''),
      errorReason: String(diag?.reason || ''),
      errorHint: String(diag?.hint || ''),
      errorEntry: String(diag?.entryName || ''),
      /* `detail` 是排障真源（含 HTTP 状态 / 条目名 / 原始 err.message）。
         它必须跟着队列行走：用户点「复制完整诊断」时要拷的就是这一份，
         而不是让用户回日志面板里再找一次。 */
      errorDetail: String(diag?.detail || ''),
      /* 三联引导的坐标由 core 的 ERROR_GUIDANCE 单一真源给出：
         UI 只负责把 helpTopic 交给帮助面板、把 docSlug 交给 resolveDocsUrl()，
         绝不在 UI 里写死「哪个错误看哪一页文档」。 */
      errorHelpTopic: String(diag?.helpTopic || 'report'),
      errorDocSlug: String(diag?.docSlug || 'issue-report'),
      errorSuggestLog: diag?.suggestLog === true,
      errorCorrelationId: String(diag?.correlationId || context?.correlationId || ''),
    };
  }

  /** 对外的「生成」入口：**永不阻塞**，一律先入队；队列串行执行。 */
  function generate(args = {}) {
    const packages = Array.isArray(args.packages) ? args.packages : [];
    if (!packages.length) { view.toast(t('toast.selectExportFirst')); return; }
    const label = t('taskq.labelGenerate', { n: packages.length, target: args.target || '' });
    enqueueTask({ type: 'generate', label, run: () => executeGenerate(args) });
  }

  /** 宿主拉取：排入统一队列；不支持暂停，但可中断插件侧请求。
   *  G-34 前置守卫：非插件态无宿主可拉取，入队前直接拒绝；
   *  杜绝队内守卫 toast 被队列「完成」toast 覆盖成假成功。 */
  function enqueueHostPull() {
    if (!host.isPlugin) { view.toast(t('toast.webNoHost')); return Promise.resolve({ status: 'standalone' }); }
    const job = enqueueTask({
      type: 'pull',
      label: t('taskq.labelPull'),
      canPause: false,
      cancel: () => { try { activePullAbort?.abort(); } catch { /* 已结束 */ } },
      run: async () => { await fetchFromHost(); return 'done'; },
    });
    return job?.promise;
  }

  /** 恢复写回：排入统一队列；批次边界可中断。
   *  G-34 前置守卫：恢复写回依赖宿主端点，非插件态入队前直接拒绝；
   *  杜绝队内 pluginOnlyRestore toast 被队列「完成」toast 覆盖成假成功。 */
  function enqueueRestore(ids) {
    if (!host.isPlugin) { view.toast(t('toast.pluginOnlyRestore')); return Promise.resolve({ status: 'standalone' }); }
    const targets = (Array.isArray(ids) ? ids : []).map(pkgById).filter((p) => p && p.zone === 'export');
    if (!targets.length) { view.toast(t('toast.selectExportPack')); return Promise.resolve({ status: 'empty' }); }
    const job = enqueueTask({
      type: 'restore',
      label: t('taskq.labelRestore', { n: targets.length }),
      canPause: false,
      cancel: () => { restoreCancelRequested = true; },
      run: async () => {
        restoreCancelRequested = false;
        const result = await restoreSelected(ids);
        return (result === 'aborted' || restoreCancelRequested) ? 'aborted' : 'done';
      },
    });
    return job?.promise;
  }

  /** 云端备份：排入统一队列；上传循环接收 AbortSignal。 */
  function enqueueCloudBackup(options = {}) {
    const job = enqueueTask({
      type: 'cloud',
      label: t('taskq.labelCloud', { provider: String(options.provider || 's3').toUpperCase() }),
      canPause: false,
      cancel: () => { cloudCancelRequested = true; },
      run: async ({ signal }) => {
        cloudCancelRequested = false;
        await backupSelectedToCloud({ ...options, signal });
        return cloudCancelRequested || signal?.aborted ? 'aborted' : 'done';
      },
    });
    return job?.promise;
  }

  /**
   * 一键自动备份：自动拉取 → 按当前图表勾选/扩展模式修剪 → 生成导出 →
   * 上传 → 校验成功 → 按设置删除自动流程包。
   * 全程只用现有能力，不引入后台 cron；失败时保留包并如实记录。
   */
  function enqueueAutoBackup(options = {}) {
    if (!host.isPlugin) { view.toast(t('toast.webNoHost')); return Promise.resolve({ status: 'standalone' }); }
    const job = enqueueTask({
      type: 'autobackup',
      label: t('taskq.labelAutoBackup', { provider: String(options.provider || 's3').toUpperCase() }),
      canPause: false,
      canAbort: true,
      cancel: () => {
        cloudCancelRequested = true;
        try { activePullAbort?.abort(); } catch { /* 已结束 */ }
      },
      run: async ({ signal }) => {
        cloudCancelRequested = false;
        return autoBackup({ ...options, signal });
      },
    });
    return job?.promise;
  }

  async function autoBackup({
    provider = 's3', config = {}, mode = 'full', setName = 'default', retention = 10, signal = null,
    plan = null,
  } = {}) {
    if (!host.isPlugin) { view.toast(t('toast.webNoHost')); return 'failed'; }
    const before = new Set(state.packages.map((p) => p.id));
    const vt = view.getState();
    /* 目标平台：计划优先（计划是用户显式保存的意图），其次当前 UI 选择。
       计划里存的是布局码（st/l/tt/pt），UI 选择器用的是显示名，必须经
       `targetNameOfPlatform()` 归一，否则 `executeGenerate` 会因找不到目标而失败。 */
    const plannedTarget = targetNameOfPlatform(plan?.target?.platform);
    const targetName = plannedTarget || vt.target || state.target;
    view.setProgress(2, t('progress.autoPull'));
    logger.info(t('log.autoStart'));

    let pulled = false;
    try {
      pulled = host.platform === 'pt'
        ? await pullFromPt(readPtExportOptions() || { moduleIds: [], includeSecrets: false }, { autoFlow: true })
        : await pullFromHost(FULL_SELECTION, false, { autoFlow: true });
    } catch (err) {
      logger.error(t('log.autoPullFailed', { msg: err?.message || err }));
      return 'failed';
    }
    if (!pulled) {
      logger.warn(t('log.autoPullFailed', { msg: 'pull-returned-false' }));
      return 'failed';
    }
    await syncPackages();
    const autoImport = state.packages
      .filter((p) => p.zone === 'import' && p.autoFlow === 'pull' && !before.has(p.id))
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))[0];
    if (!autoImport) {
      logger.warn(t('log.autoNoImport'));
      return 'failed';
    }
    logger.info(t('log.autoPulled', { name: autoImport.name }));

    view.setProgress(20, t('progress.autoGenerate'));
    let status = 'failed';
    try {
      status = await executeGenerate({
        packages: [autoImport],
        target: targetName,
        splitMb: vt.splitMb,
        filenameTemplate: vt.filenameTemplate,
        autoFlow: true,
      });
    } catch (err) {
      logger.error(t('log.autoGenerateFailed', { msg: err?.message || err }));
      return 'failed';
    }
    if (status !== 'done') return status === 'aborted' ? 'aborted' : 'failed';
    const exportIds = lastCreatedIds.slice();
    if (!exportIds.length) {
      logger.warn(t('log.autoGenerateFailed', { msg: 'no-export' }));
      return 'failed';
    }

    // 复用「生成导出包后删除导出区里的包」：开启则生成后立刻删自动导入包。
    if (settings.deleteAfterExport) {
      await removePackages([autoImport.id]);
      logger.info(t('log.autoImportDeleted', { name: autoImport.name }));
    }

    view.setProgress(60, t('progress.autoUpload'));
    const result = await backupSelectedToCloud({
      provider, config, mode, setName, retention, signal, ids: exportIds,
    });
    if (!result?.ok) {
      logger.warn(t('log.autoUploadFailed', { msg: result?.reason || (result?.aborted ? 'aborted' : 'unknown') }));
      return result?.aborted ? 'aborted' : 'failed';
    }

    if (settings.autoDeleteBackupPacks !== false) {
      const autoIds = [...new Set([...exportIds, autoImport.id])]
        .filter((id) => state.packages.some((p) => p.id === id));
      if (autoIds.length) {
        await removePackages(autoIds);
        logger.info(t('log.autoPacksDeleted', { n: autoIds.length }));
      }
    }
    view.setProgress(100, t('progress.autoDone'));
    logger.success(t('log.autoDone'));
    return 'done';
  }

  /**
   * 增量导出：取同目标布局上一份已入库的完整转换产物作基准，生成条目级差量补丁。
   * 无基准返回 null，由调用方降级为完整包并提示。
   * @returns {Promise<{deltaBlob:Blob, baseName:string, stats:object, name:string}|null>}
   */
  async function buildDeltaFor(targetBlob, name, code) {
    const candidates = state.packages
      .filter((pkg) => pkg.originCode === ORIGINS.CONVERTED
        && !pkg.metadata?.isDelta && !pkg.metadata?.deltaBase
        && (pkg.declaredLayout || pkg.layout) === code)
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    for (const base of candidates) {
      const baseBlob = await blobOf(base);
      if (!baseBlob) continue;
      const baseName = base.name || 'base.zip';
      try {
        view.setProgress(93, t('generate.deltaBuilding'));
        const { deltaBlob, stats } = await generateDeltaArchive(baseBlob, targetBlob, {
          baseName,
          target: code,
          onProgress: (done, total) => {
            view.setProgress(93 + (total > 0 ? Math.round((done / total) * 5) : 0), t('generate.deltaBuilding'));
          },
        });
        return {
          deltaBlob,
          baseName,
          stats,
          name: name.replace(/\.zip$/i, '') + '.delta.zip',
        };
      } catch (err) {
        logger.warn(`[delta] 基准 ${baseName} 生成补丁失败，尝试下一份：${err?.message || err}`);
      }
    }
    return null;
  }

  /** 增量补丁统计并入报告，供 showReport / 下载报告消费。 */
  function withDeltaStats(report, delta) {
    if (!delta) return report;
    const stats = delta.stats || {};
    const deltaStats = {
      addedCount: stats.addedCount || 0,
      modifiedCount: stats.modifiedCount || 0,
      deletedCount: stats.deletedCount || 0,
      patchSize: delta.deltaBlob?.size || 0,
      deltaBase: delta.baseName,
    };
    if (!report || typeof report !== 'object') return { delta: deltaStats };
    return { ...report, delta: deltaStats };
  }

  /** 真正执行一次生成；返回 `done|paused|aborted|empty`，失败抛错由队列记 failed。 */
  async function executeGenerate({ packages, merge = false, target, splitMb, filenameTemplate, autoFlow = false, delta = 'overwrite' }) {
    if (!packages?.length) { view.toast(t('toast.selectExportFirst')); return 'empty'; }
    /* 分卷齐套预检：缺卷必须在动解压之前就拦下来，而不是走到 45% 才崩。
       用户选择「只转在场分卷」时继续，预检结论透传给失败分类，避免重复解析。 */
    const preflight = await preflightSplitCompleteness(packages);
    /* 用户在缺卷预检里点了取消：这是**主动中止**，不是「没有可转内容」。
       标 'aborted' 才能走到中止分支（不记失败、不弹失败 toast），与用户意图一致。 */
    if (preflight.cancelled) return 'aborted';
    if (merge && packages.length >= 2) {
      return generateMerged({
        packages, target, splitMb, filenameTemplate, autoFlow, delta, inspections: preflight.inspections,
      });
    }
    state.busy = true;
    const code = targetCodeOf(target);
    const limit = splitLimitOf(splitMb);
    const created = [];
    const reports = [];
    const deltaResults = [];
    try {
      for (const pkg of packages) {
        const blob = await blobOf(pkg);
        if (!blob) continue;
        const cached = await ensurePlan(pkg.id, target);
        if (!cached) continue;
        const excluded = view.getExcludedPaths(pkg);
        const exportOptions = view.getExportOptions(pkg);
        if (code === 'st' && Array.isArray(exportOptions?.extensionFullNames) && exportOptions.extensionFullNames.length > 0) {
          const manifestSet = new Set(Array.isArray(exportOptions.extensionManifestNames) ? exportOptions.extensionManifestNames : []);
          const entityOnly = exportOptions.extensionFullNames.filter((n) => !manifestSet.has(n));
          if (entityOnly.length > 0) {
            const warnMsg = t('kb.zone.ext.point.stManifest');
            if (warnMsg && warnMsg !== 'kb.zone.ext.point.stManifest') {
              logger.warn(`[generate] ${pkg.name}: ${warnMsg}`);
              view.toast(warnMsg);
            }
          }
        }
        view.setProgress(3, t('progress.converting', { name: pkg.name }));
        const outcome = await conversionRunner.convert({
          pkg,
          blob,
          target: code,
          options: { excludedPaths: excluded, ...exportOptions },
          pctBase: 3,
          pctSpan: 92,
          resume: takeResumeFor(pkg.id),
        });
        if (outcome.paused) return 'paused';
        if (outcome.aborted) return 'aborted';
        if (outcome.report) reports.push(outcome.report);
        const resultBlob = outcome.resultBlob;
        if (!resultBlob) continue;
        /* 增量导出：只认「覆盖/增量」开关为增量，且不与分卷叠加（补丁包本身即轻量）。
           无同目标基准时降级为完整包并 toast 说明，绝不静默产出假补丁。 */
        if (delta === 'incremental' && !limit) {
          const name = resolveFilename(filenameTemplate || DEFAULT_FILENAME_TEMPLATE, {
            sourceName: pkg.name, target: code, handle: 'default-user',
            part: 'part1', category: 'all', mode: 'single',
          });
          const deltaResult = await buildDeltaFor(resultBlob, name, code);
          if (deltaResult) {
            created.push({
              blob: deltaResult.deltaBlob, name: deltaResult.name,
              isDelta: true, deltaBase: deltaResult.baseName, deltaStats: deltaResult.stats,
            });
            deltaResults.push(deltaResult);
            logger.info(`[增量] ${pkg.name} → 补丁 ${deltaResult.name}（新增 ${deltaResult.stats.addedCount} / 修改 ${deltaResult.stats.modifiedCount} / 删除 ${deltaResult.stats.deletedCount}）`);
          } else {
            created.push({ blob: resultBlob, name });
            view.toast(t('generate.deltaNoBase'));
            logger.warn(`[增量] ${pkg.name} 无同目标基准，降级为完整包`);
          }
          continue;
        }
        if (limit) {
          /* 2026-11-18（分卷内存修复 · 设计稿 4.3）：改**懒描述符**——不再把整个转换产物
             逐条解压进 entries 数组（GB 级包峰值 ≈ 2× 未压缩体积，浏览器可 OOM）。
             传 `{path, size, read}` 让 splitter 决策后才读；reader 存活期覆盖整个 split，
             异常路径 finally 必关。splitter 内部串行 read ⇒ 在飞数据 ≤ 1 个条目。 */
          const reader = await zipIo.openReader(resultBlob);
          try {
            const entries = [];
            for await (const entry of reader.entries()) {
              if (entry.isDirectory) { entry.skip(); continue; }
              entries.push({
                path: entry.fileName,
                size: entry.uncompressedSize,
                read: () => entry.read(),
              });
              entry.skip();
            }
            const split = await splitArchiveEntries(entries, {
              thresholdMB: limit, target: code, handle: 'default-user',
              filenameTemplate: filenameTemplate || DEFAULT_FILENAME_TEMPLATE,
            });
            for (const part of split.parts) {
              created.push({
                blob: part.blob, name: part.partName,
                isSplitPart: true, partIndex: part.partIndex,
                partTotal: part.totalParts, splitId: split.splitId,
              });
            }
          } finally { await reader.close(); }
        } else {
          const name = resolveFilename(filenameTemplate || DEFAULT_FILENAME_TEMPLATE, {
            sourceName: pkg.name, target: code, handle: 'default-user',
            part: 'part1', category: 'all', mode: 'single',
          });
          created.push({ blob: resultBlob, name });
        }
        logger.info(t('log.converted', { name: pkg.name }));
      }
      await deliverCreated(created, code, { autoFlow });
      if (reports.length || deltaResults.length) {
        const report = withDeltaStats(reports[reports.length - 1], deltaResults[deltaResults.length - 1]);
        view.showReport(report);
      }
      return 'done';
    } catch (err) {
      logger.error(t('log.convertFailed', { msg: err.message }));
      view.setProgress(0, t('progress.convertFailed'));
      view.toast(t('toast.convertFailed'));
      throw err;
    } finally {
      state.busy = false;
    }
  }

  /**
   * 产物落地：始终写工作区（导出区列表），**不自动下载**；下载是用户在导出区里的显式动作。
   * 是否在下载后删除该包由设置「导出后删除导出区里的包」决定。
   */
  async function deliverCreated(created, layout = 'unknown', { autoFlow = false } = {}) {
    lastCreatedIds = [];
    if (!created.length) { view.setProgress(0, t('toast.convertFailed')); return lastCreatedIds; }
    for (const item of created) {
      const id = `out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      /* 分卷元数据：仅当调用侧确实带出 splitId / partIndex 时落库，取不到不假装有。 */
      const splitMeta = item.isSplitPart && item.splitId
        ? {
          isSplitPart: true,
          splitId: item.splitId,
          ...(item.partIndex != null ? { partIndex: item.partIndex } : {}),
          ...(item.partTotal != null ? { partTotal: item.partTotal } : {}),
        }
        : {};
      const deltaMeta = item.isDelta
        ? { isDelta: true, ...(item.deltaBase ? { deltaBase: item.deltaBase } : {}) }
        : {};
      await saveFile({
        id,
        name: item.name, size: item.blob.size, blob: namedBlob(item.blob, item.name),
        layout, role: 'output',
        /* 增量产物不显式传 origin：由 db.js migrateRoleToOrigin 读 metadata.isDelta 自动归 ORIGINS.DELTA，
           待导出区据此显示「增量补丁」。普通产物维持显式 CONVERTED。 */
        ...(item.isDelta ? {} : { origin: ORIGINS.CONVERTED }),
        metadata: {
          convertedAt: Date.now(), ...splitMeta, ...deltaMeta,
          ...(autoFlow ? { autoFlow: 'export' } : {}),
        },
      });
      lastCreatedIds.push(id);
    }
    await syncPackages();
    view.setProgress(100, t('progress.exportReady'));
    view.toast(t('toast.generated', { n: created.length }));
    view.setZone('export');
    return lastCreatedIds;
  }

  /** 取本次转换要用的断点：只有「同一源包」才复用，换包则丢弃旧标记（避免拿别人的半成品续写）。 */
  function takeResumeFor(pkgId) {
    if (!pendingResume) return null;
    if (pendingResume.pkgId !== pkgId) {
      pendingResume = null;
      clearPausedMarker();
      view.setTask(null);
      logger.info(t('log.resumeDropped'));
      return null;
    }
    const resume = { taskId: pendingResume.taskId };
    pendingResume = null;
    logger.info(t('log.taskResumed'));
    return resume;
  }

  /** 「继续」：按暂停标记回到同一源包、同一目标布局。 */
  async function resumePaused() {
    const pausedJob = taskQueue.find((job) => job.status === 'paused');
    if (pausedJob) { queueResume(pausedJob.id); return; }
    const marker = pendingResume || readPausedMarker();
    if (!marker) return;
    const pkg = state.packages.find((p) => p.id === marker.pkgId);
    if (!pkg) {
      pendingResume = null;
      clearPausedMarker();
      view.setTask(null);
      view.toast(t('toast.convertFailed'));
      return;
    }
    pendingResume = marker;
    const targetName = TARGET_PLATFORMS.find((p) => p.code === marker.target)?.name || marker.target;
    await generate({ packages: [pkg], target: targetName, splitMb: view.getState().splitMb });
  }

  /* ── 连续任务队列：串行执行，可暂停 / 继续 / 中断 / 排序 ── */

  /**
   * 把队列 job 的真实迁移镜像进 `src/core/task-manager.js` 的有限状态机。
   *
   * 为什么需要镜像：队列（`index.js` 的 `taskQueue`）负责**调度**，有限状态机
   * 负责**合法迁移与断点**。两套各说各话时，出现过「队列显示已中断、状态机仍
   * running」的分裂状态，续传判定因此读到过期的 running 记录。
   *
   * 三条纪律：
   * 1. **不劫持 controller**：真正的取消信号始终是 `job.controller.signal`，
   *    状态机内部的 controller 只服务于它自己的 pause/abort 收尾，两条互不覆盖。
   * 2. **串行入链**：同一 job 的迁移必须按发生顺序落地（`_fsmChain`），
   *    否则 abort 可能先于 start 写入，留下一个永远 running 的幽灵任务。
   * 3. **失败不阻断**：状态机是可选的持久化增强层（L1-MR-1），镜像失败只记
   *    DEBUG，绝不改写队列已经确定的真实状态。
   *
   * @param {object} job 队列任务
   * @param {'start'|'paused'|'done'|'failed'|'aborted'} action
   * @returns {Promise<void>}
   */
  function mirrorQueueState(job, action) {
    if (!job || !job.id) return Promise.resolve();
    const run = (job._fsmChain || Promise.resolve()).then(async () => {
      try {
        const manager = await getTaskManager();
        if (action === 'start') {
          manager.start(job.id, job.label || job.id, { resumable: false });
        } else if (action === 'paused' && typeof manager.pause === 'function') {
          await manager.pause(job.id);
        } else if (action === 'done' && typeof manager.complete === 'function') {
          await manager.complete(job.id);
        } else if (action === 'failed' && typeof manager.fail === 'function') {
          await manager.fail(job.id);
        } else if (action === 'aborted' && typeof manager.abort === 'function') {
          await manager.abort(job.id);
        }
      } catch (err) {
        logger.debug(`[queue] 状态机镜像跳过 ${job.id}/${action}: ${err?.message || err}`);
      }
    });
    job._fsmChain = run;
    return run;
  }

  function enqueueTask({
    type = 'task', label = '', run, cancel = null, canPause = true, canAbort = true,
  }) {
    if (typeof run !== 'function') return null;
    const job = {
      id: `q${++taskSeq}`,
      type,
      label: label || t('taskq.title'),
      status: 'queued',
      pct: 0,
      run,
      cancel: typeof cancel === 'function' ? cancel : null,
      canPause: canPause !== false,
      canAbort: canAbort !== false,
      abortRequested: false,
      /* 每个任务一个关联 ID：队列行、日志面板、导出的脱敏日志三处用同一个值，
         用户报障时只要贴一个 ID 就能把整条链路串起来。 */
      correlationId: newCorrelationId('task'),
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      detail: '',
      error: '',
      resolve: null,
    };
    job.promise = new Promise((resolve) => { job.resolve = resolve; });
    taskQueue.push(job);
    logger.debug(`[queue] enqueue ${job.id} type=${job.type} label=${job.label} corr=${job.correlationId}`);
    syncQueue();
    view.toast(t('taskq.added', { label: job.label }));
    logger.info(t('taskq.added', { label: job.label }), { correlationId: job.correlationId });
    void pumpQueue();
    return job;
  }

  async function pumpQueue() {
    if (queueBusy) return;
    queueBusy = true;
    try {
      while (taskQueue.length) {
        const job = taskQueue.shift();
        queueCurrent = job;
        job.status = 'running';
        job.pct = 0;
        job.startedAt = Date.now();
        job.finishedAt = 0;
        job.error = '';
        job.errorStage = '';
        job.errorCode = '';
        job.errorReason = '';
        job.errorHint = '';
        job.errorEntry = '';
        job.errorDetail = '';
        job.errorHelpTopic = '';
        job.errorDocSlug = '';
        job.errorSuggestLog = false;
        job.errorCorrelationId = '';
        /* AbortController 由每个任务独占；signal 经 `job.run({ signal })` 透传给
           Worker / fetch / S3 / WebDAV / 分片写入边界（用户 2026-12-07 明令：
           取消必须真的停住下游，不能只把 UI 画成已中止）。 */
        job.controller = new AbortController();
        syncQueue();
        void mirrorQueueState(job, 'start');
        logger.info(t('taskq.started', { label: job.label }), { correlationId: job.correlationId });
        let status = 'done';
        try {
          status = await job.run({ signal: job.controller.signal, correlationId: job.correlationId });
        } catch (err) {
          status = 'failed';
          /* 结构化诊断一次写全：视图的 `taskErrorBoxHtml` 只认
             `errorStage/errorCode/errorReason/errorHint/errorEntry/errorDetail`，
             只写 `job.error` 会让失败条目退化成一句纯文本，用户仍不知道该改哪里。 */
          const diag = diagnoseJobError(err, TASK_STAGES.UNKNOWN, {
            ...(job.diagContext || {}),
            correlationId: job.correlationId,
          });
          Object.assign(job, diag);
          job.error = String(err?.message || err || '');
          /* 日志用同一份诊断拼一句人话（`formatQueueErrorText` 只吃 `{code,reason,hint}`），
             detail 里带 correlationId 与结构化字段，让日志面板能一键对回队列行。 */
          logger.error(formatQueueErrorText({
            code: diag.errorCode, reason: diag.errorReason, hint: diag.errorHint,
          }), {
            ...err,
            correlationId: job.correlationId,
            errorCode: diag.errorCode,
            stage: diag.errorStage,
            entryName: diag.errorEntry,
            detail: diag.errorDetail,
            hint: diag.errorHint,
            reason: diag.errorReason,
            causeChain: String(err?.cause?.message || err?.cause || ''),
          });
          /* 失败提示必须自带「原因 + 怎么办 + 三联引导」，不许只 toast 一句失败。
             `errorSuggestLog` 由 core 的 ERROR_GUIDANCE 决定：只有真需要看日志的
             错误才把用户往日志面板里带，其余走 `?`/文档即可。 */
          if (job.errorSuggestLog) {
            view.toast({
              level: 'error',
              msg: formatQueueErrorText({ code: diag.errorCode, reason: diag.errorReason, hint: '' }),
              hint: diag.errorHint,
              helpTopic: diag.errorHelpTopic,
              docSlug: diag.errorDocSlug,
              correlationId: job.correlationId,
            });
          }
        } finally {
          /* 无论成功失败都必须释放 controller 引用：长任务持有 signal 引用会让
             AbortSignal 与它的监听器一起常驻内存（审计 §B 的内存泄漏路径）。 */
          job.controller = null;
        }
        if (job.abortRequested && status !== 'paused') status = 'aborted';
        queueCurrent = null;
        if (status === 'paused') {
          job.status = 'paused';
          taskQueue.unshift(job);
          syncQueue();
          void mirrorQueueState(job, 'paused');
          view.toast(t('taskq.pausedToast'));
          break;
        }
        if (status === 'aborted') {
          job.status = 'aborted';
          job.pct = 0;
          job.finishedAt = Date.now();
          rememberFinished(job);
          job.resolve?.({ status: 'aborted' });
          syncQueue();
          void mirrorQueueState(job, 'aborted');
          view.toast(t('taskq.abortedToast'));
          logger.info(t('taskq.abortedToast'), { correlationId: job.correlationId });
          continue;
        }
        if (status === 'failed' || status === 'empty') {
          job.status = 'failed';
          job.finishedAt = Date.now();
          rememberFinished(job);
          job.resolve?.({ status: 'failed' });
          syncQueue();
          void mirrorQueueState(job, 'failed');
          continue;
        }
        job.status = 'done';
        job.pct = 100;
        job.finishedAt = Date.now();
        rememberFinished(job);
        job.resolve?.({ status: 'done' });
        syncQueue();
        void mirrorQueueState(job, 'done');
        view.toast(t('taskq.doneToast', { label: job.label }));
        logger.info(t('taskq.doneToast', { label: job.label }), { correlationId: job.correlationId });
      }
    } finally {
      queueBusy = false;
      syncQueue();
    }
  }

  function findQueueJob(id) {
    if (queueCurrent?.id === id) return { job: queueCurrent, current: true };
    const index = taskQueue.findIndex((job) => job.id === id);
    if (index >= 0) return { job: taskQueue[index], index, current: false };
    const doneIndex = queueFinished.findIndex((job) => job.id === id);
    return doneIndex >= 0 ? { job: queueFinished[doneIndex], index: doneIndex, current: false, finished: true } : null;
  }

  async function queuePause(id) {
    const hit = findQueueJob(id);
    if (!hit || !hit.current || hit.job.canPause === false) return false;
    const ok = await conversionRunner?.pause?.();
    if (ok) logger.info(t('taskq.pausedToast'));
    return !!ok;
  }

  async function queueAbort(id) {
    const hit = findQueueJob(id);
    if (!hit || hit.job.canAbort === false) return false;
    if (!hit.current) {
      const wasPaused = hit.job.status === 'paused';
      hit.job.status = 'aborted';
      // 红队修复：finished 任务的 index 属于 queueFinished，不能拿去 splice taskQueue（会误删在途任务）。
      if (hit.finished) queueFinished.splice(hit.index, 1);
      else taskQueue.splice(hit.index, 1);
      if (wasPaused) await conversionRunner?.abort?.();
      hit.job.resolve?.({ status: 'aborted' });
      syncQueue();
      return true;
    }
    // 生成任务走转换器的协作式中止；其它长任务走 AbortSignal + 各自的 cancel 钩子。
    if (hit.job.type === 'generate') return !!(await conversionRunner?.abort?.());
    try { hit.job.controller?.abort?.(); } catch { /* 已结束 */ }
    try { hit.job.cancel?.(); } catch { /* 取消钩子失败不阻断标记 */ }
    hit.job.abortRequested = true;
    return true;
  }

  function queueResume(id) {
    const index = taskQueue.findIndex((job) => job.id === id && job.status === 'paused');
    if (index < 0) return false;
    /* 2026-11-18 修复（E2E R9 契约抓到的真 bug）：队列 job 恢复此前**不回填 pendingResume**
       ⇒ job 重跑时 takeResumeFor() 拿到 null，暂停留下的半成品被静默无视、整包重做
       （R7 的「已保留半成品」与实际续传行为自相矛盾）。回填暂停标记，两条恢复路径
       （队列恢复 / 跨重载标记恢复）语义对齐。 */
    if (!pendingResume) {
      const marker = readPausedMarker();
      if (marker && marker.taskId) pendingResume = marker;
    }
    const [job] = taskQueue.splice(index, 1);
    job.status = 'queued';
    taskQueue.unshift(job);
    syncQueue();
    void pumpQueue();
    return true;
  }

  function queueMove(id, delta) {
    const index = taskQueue.findIndex((job) => job.id === id);
    const next = index + Number(delta || 0);
    if (index < 0 || next < 0 || next >= taskQueue.length) return false;
    const [job] = taskQueue.splice(index, 1);
    taskQueue.splice(next, 0, job);
    syncQueue();
    return true;
  }

  function queueRemove(id) {
    const index = taskQueue.findIndex((job) => job.id === id);
    if (index >= 0) { taskQueue.splice(index, 1); syncQueue(); return true; }
    const doneIndex = queueFinished.findIndex((job) => job.id === id);
    if (doneIndex >= 0) { queueFinished.splice(doneIndex, 1); syncQueue(); return true; }
    return false;
  }

  async function downloadPending(id) {
    await exportQueue.download(id);
    const item = exportQueue.items.find((it) => it.id === id);
    if (item?.storedId) exportQueue.remove(id);
    await syncPackages();
  }

  async function stashPending(id) {
    await exportQueue.stash(id);
    const item = exportQueue.items.find((it) => it.id === id);
    if (item?.storedId) {
      exportQueue.remove(id);
      await syncPackages();
      view.toast(t('toast.generated', { n: 1 }));
    }
  }

  function downloadReport(report) {
    const blob = new Blob([reportToHuman(report)], { type: 'text/plain;charset=utf-8' });
    downloadBlob(blob, `report_${Date.now()}.txt`);
  }

  function escapeText(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  /** 同名即停：列出冲突路径与涉及份数，绝不静默覆盖。 */
  function showMergeConflicts(conflicts) {
    const rows = conflicts.slice(0, 50)
      .map((c) => `${escapeText(c.path)} <span class="sub">×${c.sources.length}</span>`)
      .join('<br>');
    logger.error(t('log.mergeConflict', { n: conflicts.length }));
    view.openModal(t('lan.mergeConflictTitle'), t('lan.mergeConflictBody'), [
      `<div class="chart-unavailable" style="margin:0">${rows}</div>`,
    ], [{ label: t('lan.gotIt'), primary: true, onClick: () => view.closeModal() }]);
  }

  /**
   * 合并模式：各包先按合并树里自己的勾选转换，再把产物合并成一个包。
   * 同名路径直接停止（用户 2026-10-27 裁定）。
   */
  /**
   * 合并多包后统一转换。
   *
   * `inspections` 来自生成前的分卷齐套预检（Map<pkgId, inspection>）：必须继续往
   * `conversionRunner.convert` 透传，否则「用户已确认只转在场分卷」的结论会被丢掉，
   * 失败分类又退回「卷数未知」，白做一遍预检。
   */
  async function generateMerged({ packages, target, splitMb, filenameTemplate, autoFlow = false, delta = 'overwrite', inspections = null }) {
    /* 预检结论登记进队列条目的诊断上下文：`pumpQueue` 的 catch 会把它交给
       `diagnoseJobError(err, stage, job.diagContext)`，失败原因/建议才能用上齐套结论。 */
    if (inspections instanceof Map && inspections.size) {
      const job = findQueueJob(queueCurrent?.id || '')?.job || queueCurrent;
      if (job) job.diagContext = { ...(job.diagContext || {}), splitInspections: inspections };
    }
    const code = targetCodeOf(target);
    const limit = splitLimitOf(splitMb);
    const plan = view.getMergedPlan(packages);
    // 红队修复：0 是合法压缩级别（不压缩），不能用 || 5 吞掉；仅非有限数回退默认。
    const rawCompression = Number(view.getState().compression);
    const compression = Number.isFinite(rawCompression) ? rawCompression : 5;
    const blobs = [];
    const reports = [];
    const deltaResults = [];
    try {
      for (const pkg of packages) {
        const blob = await blobOf(pkg);
        if (!blob) continue;
        if (!(await ensurePlan(pkg.id, target))) continue;
        view.setProgress(3, t('progress.converting', { name: pkg.name }));
        const outcome = await conversionRunner.convert({
          pkg,
          blob,
          target: code,
          options: { excludedPaths: plan.excludedByPkg[pkg.id], ...plan.optionsByPkg[pkg.id] },
          pctBase: 3,
          pctSpan: 50,
          resume: takeResumeFor(pkg.id),
        });
        if (outcome.paused) return 'paused';
        if (outcome.aborted) return 'aborted';
        if (outcome.report) reports.push(outcome.report);
        if (outcome.resultBlob) blobs.push(outcome.resultBlob);
        logger.info(t('log.converted', { name: pkg.name }));
      }
      if (!blobs.length) { view.toast(t('toast.convertFailed')); return 'failed'; }

      view.setProgress(55, t('progress.merging'));
      const merged = await mergeConvertedBlobs(blobs, {
        compressionLevel: compression,
        onProgress: (done, total) => {
          view.setProgress(55 + Math.round((done / Math.max(1, total)) * 35), t('progress.merging'));
        },
      });
      if (!merged.ok) {
        view.setProgress(0, t('progress.convertFailed'));
        showMergeConflicts(merged.conflicts);
        return 'failed';
      }

      const created = [];
      if (limit) {
        /* 2026-11-18（分卷内存修复）：与单包路径同构——懒描述符 + reader 存活期覆盖 split，
           免整包解压驻留内存。 */
        const reader = await zipIo.openReader(merged.blob);
        try {
          const entries = [];
          for await (const entry of reader.entries()) {
            if (entry.isDirectory) { entry.skip(); continue; }
            entries.push({ path: entry.fileName, size: entry.uncompressedSize, read: () => entry.read() });
            entry.skip();
          }
          const split = await splitArchiveEntries(entries, {
            thresholdMB: limit, target: code, handle: 'default-user',
            filenameTemplate: filenameTemplate || DEFAULT_FILENAME_TEMPLATE,
          });
          for (const part of split.parts) created.push({
            blob: part.blob, name: part.partName,
            isSplitPart: true, partIndex: part.partIndex,
            partTotal: part.totalParts, splitId: split.splitId,
          });
        } finally { await reader.close(); }
      } else {
        const name = resolveFilename(filenameTemplate || DEFAULT_FILENAME_TEMPLATE, {
          sourceName: 'merged', target: code, handle: 'default-user',
          part: 'part1', category: 'all', mode: 'single',
        });
        if (delta === 'incremental') {
          const deltaResult = await buildDeltaFor(merged.blob, name, code);
          if (deltaResult) {
            created.push({
              blob: deltaResult.deltaBlob, name: deltaResult.name,
              isDelta: true, deltaBase: deltaResult.baseName, deltaStats: deltaResult.stats,
            });
            deltaResults.push(deltaResult);
            logger.info(`[增量] 合并包 → 补丁 ${deltaResult.name}（新增 ${deltaResult.stats.addedCount} / 修改 ${deltaResult.stats.modifiedCount} / 删除 ${deltaResult.stats.deletedCount}）`);
          } else {
            created.push({ blob: merged.blob, name });
            view.toast(t('generate.deltaNoBase'));
            logger.warn('[增量] 合并包无同目标基准，降级为完整包');
          }
        } else {
          created.push({ blob: merged.blob, name });
        }
      }
      logger.info(t('log.mergeDone', { n: packages.length, files: merged.fileCount }));
      await deliverCreated(created, code, { autoFlow });
      if (reports.length || deltaResults.length) {
        const report = withDeltaStats(reports[reports.length - 1], deltaResults[deltaResults.length - 1]);
        view.showReport(report);
      }
      return 'done';
    } catch (err) {
      logger.error(t('log.convertFailed', { msg: err.message }));
      view.setProgress(0, t('progress.convertFailed'));
      view.toast(t('toast.convertFailed'));
      throw err;
    } finally {
      state.busy = false;
    }
  }

  /**
   * 「从聊天库导出」：纯库模式把库里的聊天产出一个**目标平台数据包**。
   * 产物按「统一出口」走导出区（origin=converted，与普通转换产物同通道；
   * 下载是用户在导出区里的显式动作）。不落导入区当源包——转换产物再当源是双重转换；
   * 目标平台取当前 UI 选择（此前硬编码 st，用户选了 pt 也只会出 ST 布局）。
   */
  async function exportLibrary() {
    try {
      const target = targetCodeOf(view.getState().target);
      const pack = await exportLibraryToPack({ target });
      if (!pack?.ok || !pack.blob) { view.toast(pack?.reason || t('toast.noChats')); return; }
      const name = `library-export-${target}.zip`;
      await saveFile({
        id: `out-lib-${Date.now()}`,
        name, size: pack.blob.size, blob: namedBlob(pack.blob, name),
        layout: target, role: 'output', origin: ORIGINS.CONVERTED,
        metadata: { libraryExport: true, convertedAt: Date.now() },
      });
      await syncPackages();
      view.toast(t('toast.libraryExported'));
      view.setZone('export');
    } catch (err) {
      logger.error(t('log.libraryExportFailed', { msg: err.message }));
    }
  }

  /** 从 zip 里取单个条目的字节（私有件传云用）。 */
  async function readZipEntry(sourceBlob, path) {
    if (!path) return null;
    const reader = await zipIo.openReader(sourceBlob);
    try {
      for await (const entry of reader.entries()) {
        if (entry.fileName === path) {
          const data = await entry.read();
          return new Blob([data], { type: 'application/octet-stream' });
        }
        entry.skip();
      }
      return null;
    } finally {
      await reader.close();
    }
  }

  /**
   * 私有件「传云」：把包内单个私有文件装进插件容器，上传到宿主 `user/files`。
   * ST/Luker 原生 `/api/files/upload`（base64 JSON，上限 500 MB）；不可用时只提示，不阻塞。
   */
  async function uploadPrivate(payload) {
    const { name = '', path = '', pkgId = null } = payload || {};
    const activeId = view.getState?.().source?.pkgId || null;
    const pkg = pkgById(pkgId) || pkgById(activeId) || state.packages[0];
    if (!pkg || !path) { view.toast(t('toast.privateUploadMissing')); return; }
    if (!userFilesSupported(hostKey)) { view.toast(t('toast.privateUploadUnsupported')); return; }

    const run = async () => {
      const blob = await blobOf(pkg);
      if (!blob) { view.toast(t('toast.privateUploadMissing')); return; }
      const entry = await readZipEntry(blob, path);
      if (!entry) { view.toast(t('toast.privateUploadMissing')); return; }
      const pkgLayout = (pkg.declaredLayout && pkg.declaredLayout !== 'unknown')
        ? pkg.declaredLayout
        : (pkg.host === 'luker' ? 'l' : (pkg.host || 'unknown'));
      const { blob: container } = await packPrivateContainer([{ path, blob: entry }], {
        sourceLayout: pkgLayout,
        targetLayout: pkgLayout,
      });
      const stem = sanitizeUserFileName(String(name || path.split('/').pop() || 'private').replace(/\.json$/i, '')) || 'private';
      const fileName = `private_${stem}_${Date.now()}.zip`;
      const result = await uploadUserFile(fileName, container, { platform: hostKey });
      if (!result.ok) {
        logger.error(t('log.privateUploadFailed', { msg: result.detail || result.reason }));
        view.toast(t('toast.privateUploadFailed'));
        return;
      }
      logger.info(t('log.privateUploaded', { name: fileName, path: result.path }));
      addPrivateFile({
        name: fileName,
        path: result.path,
        uploadedAt: Date.now(),
        sizeBytes: container.size,
        sourceName: name || path,
      });
      view.setPrivateFiles(loadPrivateFiles());
      view.toast(t('toast.privateUploaded'));
    };

    if (settings.trafficPrompt) {
      view.confirmTraffic(run, {
        onNever: () => { settings.trafficPrompt = false; saveSettings(settings); },
      });
      return;
    }
    await run();
  }

  function pickJsonFile() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.addEventListener('change', () => resolve(input.files?.[0] || null), { once: true });
      // 红队修复：用户取消文件选择时不触发 change，Promise 会悬挂；cancel 事件兜底 resolve(null)。
      input.addEventListener('cancel', () => resolve(null), { once: true });
      input.click();
    });
  }

  /** 更新日志弹窗：auto=true 显示本次更新摘要；否则显示**从新到旧**的完整提交。 */
  /** 更新日志弹窗：支持本地/云端切换、严格分段懒加载（15条/窗）、从新到旧与从旧到新排序（2026-11-18 用户裁定）。 */
  function resolveSelfExtensionName() {
    try {
      const u = typeof import.meta?.url === 'string' ? import.meta.url : '';
      const m = /\/extensions\/(?:third-party\/)?([^/?#]+)\//i.exec(u);
      if (m && m[1]) return decodeURIComponent(m[1]);
    } catch { /* fallback */ }
    return 'ST-pack-transfer';
  }

  function openChangelog({ auto = false } = {}) {
    let source = (settings?.gitCloudReadOn) ? 'cloud' : 'local';
    let sortOrder = 'desc';
    let releaseOnly = false;
    let localCommits = fullChangelog();
    let cloudCommits = null;
    let activeCommits = localCommits;
    let currentOffset = 0;
    const PAGE_SIZE = 15;

    /* ── 更新中心状态（2026-12-09：changelog 面板全面改为更新面板） ──
       三档通道 / 状态机 / 领先落后口径移植自 Luker public/scripts/update-center.js。
       更新的执行**一律**走 updateInstalledExtension()（插件内统一更新通道），
       本面板不直接调用宿主 /api/extensions/update。 */
    let ring = normalizeRing(settings?.updateRing) || 'release';
    let updateState = { status: 'checking', transition: '', branches: [], target: null, branch: '', errorDetail: '' };
    let compareState = null;
    let cloudReleases = null;
    let cachedHostGit = null;
    let updateBusy = false;
    let checkSeq = 0;

    /**
     * 渲染更新日志行。
     *
     * SHA 列折叠（2026-11-19 用户实测：日期右侧出现贯穿整屏的竖直空白带）：
     * 内置发布清单 fallback 的条目 `sha` 为空（`changelog.js` 两处），三列网格里
     * 58px 的 SHA 列恒定空白。**按整页判定**而非逐行折叠——逐行折叠会让说明列
     * 左右错位，比空白更难读。判据：本页全部条目都没有 SHA 时整体降为两列。
     */
    function renderRows(items, { showSha = true } = {}) {
      return items.map((entry) => {
        const tags = Array.isArray(entry.tags) && entry.tags.length
          ? entry.tags
          : (entry.release ? [`v${entry.release}`] : []);
        const isRelease = tags.length > 0;
        const hasSha = Boolean(showSha && entry.sha);
        return '<div class="changelog-row' + (isRelease ? ' is-release' : '') + '"'
          + ' data-changelog-release="' + (isRelease ? '1' : '0') + '"'
          + ' data-sha="' + (hasSha ? '1' : '0') + '">'
          + '<span class="changelog-date">' + escapeText(entry.date || '') + '</span>'
          + (hasSha
            ? '<code class="changelog-sha">' + escapeText(entry.sha) + '</code>'
            : '<span class="changelog-sha is-empty" aria-hidden="true"></span>')
          + '<span class="changelog-msg">'
          + (isRelease ? '<span class="changelog-tag">🏷 ' + escapeText(tags.join(' / ')) + '</span>' : '')
          + escapeText(entry.subject || '') + '</span>'
          + '</div>';
      }).join('');
    }

    /** 本页是否存在任何带 SHA 的条目：决定是否保留 SHA 列（避免整列空白）。 */
    function pageHasSha(items) {
      return (items || []).some((entry) => Boolean(entry && entry.sha));
    }

    function buildHeaderHtml() {
      return '<div class="changelog-toolbar">'
        + '<div class="segmented" id="changelog-source-tabs">'
          + '<button type="button" class="seg-btn' + (source === 'local' ? ' active' : '') + '" data-cl-source="local">' + escapeText(t('changelog.sourceLocal')) + '</button>'
          + '<button type="button" class="seg-btn' + (source === 'cloud' ? ' active' : '') + '" data-cl-source="cloud">' + escapeText(t('changelog.sourceCloud')) + '</button>'
        + '</div>'
        + '<button type="button" class="btn" id="changelog-open-whats-new">' + escapeText(t('whatsNew.openAnnouncement')) + '</button>'
        + '<button type="button" class="btn" id="changelog-sort-toggle">'
          + escapeText(sortOrder === 'desc' ? t('changelog.sortNewest') : t('changelog.sortOldest'))
        + '</button>'
        + '<label class="check changelog-filter">'
          + '<input type="checkbox" id="changelog-release-only"' + (releaseOnly ? ' checked' : '') + '> '
          + escapeText(t('changelog.releaseOnly'))
        + '</label>'
      + '</div>';
    }

    function ringLabelKey(r) {
      if (r === 'release') return 'updCenter.ringRelease';
      if (r === 'prerelease') return 'updCenter.ringPrerelease';
      return 'updCenter.ringDev';
    }

    function headIconClass(status) {
      switch (status) {
        case 'checking':
        case 'running':
          return 'fa-solid fa-spinner fa-spin';
        case 'update_available':
          return 'fa-solid fa-arrow-up';
        case 'can_switch_target':
          return 'fa-solid fa-arrows-rotate';
        case 'up_to_date':
        case 'completed':
          return 'fa-solid fa-check';
        case 'error':
          return 'fa-solid fa-triangle-exclamation';
        default:
          return 'fa-solid fa-circle-info';
      }
    }

    /**
     * 更新状态区块（顶栏之下，对标 Luker update-center.js 信息层级）：
     * 1. 页头：状态徽章 + 状态标题 + 当前→目标过渡徽标 + 三段式轨道切换（Stable / RC / Dev）
     * 2. 环境条：当前宿主形态 + 版本/分支/短SHA + 手动「检查更新」按钮
     * 3. 提示条/折叠错误详情（严禁渲染空容器与未清洗换行）
     * 4. 发布说明卡（Stable / RC）或提交领先落后摘要（Dev）
     * 5. 动作行：主按钮（随轨道与状态自适应）+ 次按钮（稍后）+ 外部跳转链接
     */
    function buildUpdateBlockHtml() {
      const head = headerDescriptor(updateState.status);
      const toneClass = head.tone
        ? ' is-' + head.tone
        : ((updateState.status === 'up_to_date' || updateState.status === 'completed') ? ' is-ok' : '');
      const suppressIncompleteCompare = Boolean(
        compareState?.incompleteLocal
        && updateState.status === 'up_to_date'
        && updateState.reason === 'host-says-up-to-date',
      );
      const compareLine = (ring === 'dev' && compareState && !suppressIncompleteCompare)
        ? sanitizeStatusText(formatCompareSummary(compareState, t))
        : '';
      const secondary = secondaryActionLabel(updateState.status);
      const primaryMeta = primaryActionMeta(updateState);
      const link = footerLinkMeta({
        ring,
        target: updateState.target || {},
      });

      let reasonLine = '';
      if (updateState.status === 'revision_unknown') {
        if (updateState.reason === 'history-lost') reasonLine = t('updCenter.historyLost');
        else if (updateState.reason === 'no-host-endpoint') reasonLine = t('updCenter.noHostEndpoint');
        else if (updateState.reason === 'local-shallow-clone') reasonLine = t('updCenter.localShallowClone');
        else if (updateState.reason === 'cloud-truncated') reasonLine = t('updCenter.cloudTruncated');
        else if (updateState.reason === 'no-release-in-ring') reasonLine = t('updCenter.noReleaseInRing');
        else reasonLine = t('updCenter.noRemote');
      } else if (updateState.status === 'can_switch_target') {
        if (updateState.reason === 'align_to_tag') reasonLine = t('updCenter.alignToTag');
        else if (updateState.reason === 'ahead_of_ring') reasonLine = t('updCenter.aheadOfRing');
        else if (updateState.reason === 'reattach_branch') reasonLine = t('updCenter.reattachBranch');
      }
      reasonLine = sanitizeStatusText(reasonLine);
      const errorDetail = updateState.status === 'error'
        ? sanitizeMultilineText(updateState.errorDetail || updateState.reason || '')
        : '';

      const ringTabsHtml = '<div class="segmented upd-ring-tabs" id="upd-ring" role="radiogroup" aria-label="'
        + escapeText(t('updCenter.channel')) + '">'
        + UPDATE_RINGS.map((r) => '<button type="button" class="seg-btn' + (r === ring ? ' active' : '')
          + '" data-upd-ring="' + r + '" aria-checked="' + (r === ring ? 'true' : 'false') + '"'
          + (updateBusy ? ' disabled' : '') + '>'
          + escapeText(t(ringLabelKey(r))) + '</button>').join('')
        + '</div>';

      const envShell = host.isPlugin
        ? (getHostLabel?.(host.platform) || t('updCenter.envHost'))
        : t('updCenter.envStandalone');
      const localRev = String(updateState.current?.revision || APP_COMMIT || localCommits?.[0]?.sha || '').slice(0, 8);
      const identityParts = [
        APP_VERSION ? (/^\d+\.\d+/.test(APP_VERSION) ? 'v' + APP_VERSION : APP_VERSION) : '',
        updateState.branch || '',
        localRev && localRev !== APP_VERSION ? localRev : '',
      ].filter(Boolean);

      const envStripHtml = '<div class="upd-env-strip">'
        + '<span class="upd-env-shell">' + escapeText(envShell) + '</span>'
        + (identityParts.length
          ? '<span class="upd-env-identity">' + escapeText(identityParts.join(' · ')) + '</span>'
          : '')
        + '<button type="button" class="btn upd-check-inline" id="upd-recheck"'
          + (updateBusy || updateState.status === 'checking' ? ' disabled' : '') + '>'
          + escapeText(t(updateState.status === 'checking' ? 'updCenter.checking' : 'updCenter.check'))
        + '</button>'
        + '</div>';

      let releaseCardHtml = '';
      if (ring !== 'dev' && updateState.target && (updateState.target.tagName || updateState.target.version)) {
        const tagLabel = updateState.target.tagName || ('v' + updateState.target.version);
        const pubDate = sanitizeStatusText(updateState.target.publishedAt || '');
        const notes = sanitizeMultilineText(updateState.target.releaseNotes || '');
        const notesPreview = notes.length > 420 ? notes.slice(0, 420).trimEnd() + '…' : notes;
        releaseCardHtml = '<div class="upd-release-card">'
          + '<div class="upd-release-head">'
            + '<span class="upd-release-tag">' + escapeText(tagLabel) + '</span>'
            + (pubDate ? '<span class="upd-release-date">' + escapeText(pubDate) + '</span>' : '')
          + '</div>'
          + (notesPreview
            ? '<div class="upd-release-notes">' + escapeText(notesPreview) + '</div>'
            : '<div class="upd-release-empty">' + escapeText(t('updCenter.noReleaseNotes')) + '</div>')
          + '</div>';
      }

      const errorDetailsHtml = errorDetail
        ? '<details class="upd-error-details">'
            + '<summary>' + escapeText(t('updCenter.errorDetails')) + '</summary>'
            + '<pre class="upd-error-detail">' + escapeText(errorDetail) + '</pre>'
          + '</details>'
        : '';

      const canNativeUpdate = !!(host.isPlugin && supportsNativeUpdate(host.platform));
      const canActNow = secondary.isActionable && canNativeUpdate && updateState.actionable !== false;
      const btnHtml = [];
      if (canActNow) {
        btnHtml.push('<button type="button" class="btn" id="upd-later">'
          + escapeText(t(secondary.labelKey)) + '</button>');
        const primaryLabel = updateBusy
          ? t('updCenter.running')
          : t(primaryMeta.labelKey, primaryMeta.params || {});
        btnHtml.push('<button type="button" class="btn accent" id="upd-update-now"'
          + (updateBusy ? ' disabled' : '') + '>'
          + escapeText(primaryLabel) + '</button>');
      }
      if (link) {
        btnHtml.push('<a class="upd-foot-link" href="' + escapeText(link.url) + '"'
          + ' target="_blank" rel="noopener noreferrer">'
          + escapeText(t(link.labelKey)) + ' ↗</a>');
      }

      const transitionText = sanitizeStatusText(updateState.transition || '');

      return '<div class="upd-block' + toneClass + '">'
        + '<div class="upd-head">'
          + '<span class="upd-head-badge' + toneClass + '" aria-hidden="true"><i class="' + headIconClass(updateState.status) + '"></i></span>'
          + '<div class="upd-head-main">'
            + '<span class="upd-head-title">' + escapeText(t(head.titleKey)) + '</span>'
            + (transitionText
              ? '<code class="upd-transition">' + escapeText(transitionText) + '</code>'
              : '')
          + '</div>'
          + ringTabsHtml
        + '</div>'
        + envStripHtml
        + (compareLine ? '<div class="upd-compare">' + escapeText(compareLine) + '</div>' : '')
        + (reasonLine ? '<div class="upd-callout">' + escapeText(reasonLine) + '</div>' : '')
        + errorDetailsHtml
        + releaseCardHtml
        + (btnHtml.length ? '<div class="upd-actions">' + btnHtml.join('') + '</div>' : '')
        + (canNativeUpdate ? '<div class="upd-hint">' + escapeText(t('updCenter.updateHint')) + '</div>' : '')
      + '</div>';
    }

    const initialResult = paginateChangelog(activeCommits, {
      offset: 0, limit: PAGE_SIZE, sortOrder, releaseOnly,
    });
    currentOffset = initialResult.items.length;

    const listHtml = '<div class="changelog-list" id="changelog-list-container">'
      + (renderRows(initialResult.items, { showSha: pageHasSha(activeCommits) }) || '<div class="ext-note">' + escapeText(t('log.empty')) + '</div>')
      + '</div>';
    const moreBtnHtml = '<div id="changelog-more-area" style="text-align:center;margin-top:8px;' + (initialResult.hasMore ? '' : 'display:none') + '">'
      + '<button type="button" class="btn" id="changelog-load-more" style="font-size:11px;padding:3px 14px">'
      + t('changelog.loadMore')
      + '</button>'
      + '</div>';
    const body = '<div class="changelog-modal-wrap">'
      + '<div id="upd-block-host">' + buildUpdateBlockHtml() + '</div>'
      + buildHeaderHtml()
      + listHtml
      + moreBtnHtml
      + '</div>';

    if (!view.isTutorialMode?.()) markSeenVersion(APP_VERSION);
    const actionList = [];
    if (auto) {
      const neverLabel = document.createElement('label');
      neverLabel.className = 'check changelog-never-fixed';
      neverLabel.style.marginRight = 'auto';
      neverLabel.style.fontSize = '12px';
      neverLabel.style.display = 'inline-flex';
      neverLabel.style.alignItems = 'center';
      neverLabel.style.gap = '6px';
      neverLabel.innerHTML = '<input type="checkbox" id="changelog-never"> '
        + escapeText(t('changelog.never'));
      actionList.push({ node: neverLabel });
    }
    actionList.push({
      label: t('modal.close'),
      primary: true,
      onClick: () => {
        const never = document.getElementById('changelog-never');
        if (never?.checked) {
          settings.showChangelogOnUpdate = false;
          saveSettings(settings);
          view.applySettings?.(settings);
        }
        view.closeModal();
      },
    });

    view.openModal(
      auto ? t('changelog.updateTitle', { version: APP_VERSION }) : t('changelog.fullTitle'),
      auto ? t('changelog.updateDesc') : t('changelog.fullDesc'),
      [body],
      actionList,
      { hideCloseX: true, bodyClass: 'is-scroll-isolated' },
    );

    function updateListDisplay() {
      const paged = paginateChangelog(activeCommits, {
        offset: 0, limit: PAGE_SIZE, sortOrder, releaseOnly,
      });
      currentOffset = paged.items.length;
      const listEl = document.getElementById('changelog-list-container');
      if (listEl) {
        // dom-injection-guard:allow (renderRows outputs escaped commit data)
        listEl.innerHTML = renderRows(paged.items, { showSha: pageHasSha(activeCommits) }) || ('<div class="ext-note">' + escapeText(t('log.empty')) + '</div>');
      }
      const moreArea = document.getElementById('changelog-more-area');
      if (moreArea) moreArea.style.display = paged.hasMore ? '' : 'none';
      const sortBtn = document.getElementById('changelog-sort-toggle');
      if (sortBtn) {
        sortBtn.textContent = sortOrder === 'desc'
          ? t('changelog.sortNewest')
          : t('changelog.sortOldest');
      }
    }

    async function switchSource(newSource) {
      if (source === newSource && activeCommits) return;
      source = newSource;
      document.querySelectorAll('#changelog-source-tabs [data-cl-source]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.clSource === source);
      });
      const listEl = document.getElementById('changelog-list-container');
      if (source === 'cloud') {
        if (!cloudCommits) {
          if (listEl) listEl.innerHTML = '<div class="ext-note"><i class="fa-solid fa-spinner fa-spin"></i> ' + t('changelog.fetchingCloud') + '</div>';
          try {
            cloudCommits = await fetchCloudCommits({ proxyUrl: settings?.netProxyUrl || '' });
          } catch (err) {
            if (listEl) listEl.innerHTML = '<div class="ext-note" style="color:var(--drop)">' + escapeText(err.message || t('changelog.fetchCloudFailed')) + '</div>';
            return;
          }
        }
        activeCommits = cloudCommits;
      } else {
        activeCommits = localCommits;
      }
      /* 切源必须重置分页游标与滚动位置（2026-12-09 用户实测缺陷）：
         此前切换后 currentOffset 沿用旧值、列表容器仍停在旧滚动位置，
         表现为「最新的提交划上去了、拉不回来，只剩老的」。
         两个数据源的条数与排序都不同，必须整体回到顶部重新分页。 */
      currentOffset = 0;
      if (listEl) listEl.scrollTop = 0;
      updateListDisplay();
      if (listEl) listEl.scrollTop = 0;
      recomputeCompare();
      repaintUpdateBlock();
    }

    document.getElementById('changelog-source-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cl-source]');
      if (btn) switchSource(btn.dataset.clSource);
    });

    document.getElementById('changelog-open-whats-new')?.addEventListener('click', () => { view.closeModal(); openWhatsNew({ auto: false }); });
    document.getElementById('changelog-sort-toggle')?.addEventListener('click', () => {
      sortOrder = sortOrder === 'desc' ? 'asc' : 'desc';
      updateListDisplay();
    });

    document.getElementById('changelog-release-only')?.addEventListener('change', (e) => {
      releaseOnly = !!e.target.checked;
      updateListDisplay();
    });

    document.getElementById('changelog-load-more')?.addEventListener('click', () => {
      const paged = paginateChangelog(activeCommits, {
        offset: currentOffset, limit: PAGE_SIZE, sortOrder, releaseOnly,
      });
      currentOffset += paged.items.length;
      const listEl = document.getElementById('changelog-list-container');
      if (listEl && paged.items.length) {
        // dom-injection-guard:allow (renderRows outputs escaped commit data)
        listEl.insertAdjacentHTML('beforeend', renderRows(paged.items, { showSha: pageHasSha(activeCommits) }));
      }
      const moreArea = document.getElementById('changelog-more-area');
      if (moreArea) moreArea.style.display = paged.hasMore ? '' : 'none';
    });

    /* ── 更新中心行为（2026-12-09） ──
       检查走 actions.hostExtensionGit（宿主原生 /api/extensions/version + /branches），
       更新走 updateInstalledExtension（插件内统一通道：有远端地址→安装并覆盖，
       无远端地址→宿主原生 update 端点）。本面板不自己实现 git。 */
    const selfExtName = resolveSelfExtensionName();

    function repaintUpdateBlock() {
      const host = document.getElementById('upd-block-host');
      if (!host) return;
      // dom-injection-guard:allow (buildUpdateBlockHtml 内所有插值已 escapeText)
      host.innerHTML = buildUpdateBlockHtml();
      bindUpdateActions();
    }

    /**
     * 领先/落后：本地快照 vs 云端提交，两侧集合差分开算（对齐 GitHub compare）。
     *
     * ## 为什么两侧都必须判定「基准是否完整」（2026-12-09 用户实测两处反面现象）
     *
     * 本地快照来自构建期 `git log`（`vite.config.js`），云端来自 GitHub API。
     * 两个方向都会因为「一侧窗口更短」而产生虚假数字，且根因相同：
     *
     * 1. **本地过短**：历史包用 `actions/checkout@v4` 默认浅克隆（fetch-depth 1），
     *    本地只有 1 条；云端 100 条 ⇒ 云端 99 条全被算成「落后」。
     * 2. **本地过长**：本地 303 条、云端窗口 100 条 ⇒ 本地前 100 条之外的 203 条
     *    全被算成「领先」，界面出现**「领先 303 个提交」**这种虚假数字。
     *
     * 判定为「基准不完整」时必须如实降级说明，绝不显示假数字。
     * 云端一侧已改为分页拉全量（见 `fetchCloudCommits`），因此云端通常不再截断；
     * 若仍截断（超过翻页上限），同样按不完整处理。
     */
    function recomputeCompare() {
      if (!Array.isArray(cloudCommits) || !Array.isArray(localCommits)) {
        compareState = null;
        return;
      }

      const incomplete = (reason) => {
        compareState = {
          ahead: 0,
          behind: 0,
          common: 0,
          aheadCommits: [],
          behindCommits: [],
          truncated: true,
          limit: CLOUD_COMPARE_LIMIT,
          incompleteLocal: true,
          incompleteReason: reason,
        };
      };

      /* 本地 ≤ 1 条：浅克隆产物，任何 behind 都是假的。 */
      if (localCommits.length <= 1) { incomplete('local-shallow-clone'); return; }
      /* 云端为空：没有可比基准，不能把本地全部算成领先。 */
      if (cloudCommits.length === 0) { incomplete('cloud-empty'); return; }
      /* 云端触达翻页上限：两侧窗口不对等，差集不可信。 */
      if (cloudCommits.truncated === true) { incomplete('cloud-truncated'); return; }
      /* 两侧完全没有交集：不是「领先 N / 落后 M」，而是基准对不上（如历史被重写）。 */
      const probe = compareCommits(localCommits, cloudCommits, { limit: CLOUD_COMPARE_LIMIT });
      if (probe.common === 0) { incomplete('no-common-ancestor'); return; }

      compareState = probe;
    }

    async function ensureCloudReleases(force = false) {
      if (!force && Array.isArray(cloudReleases)) return cloudReleases;
      cloudReleases = await fetchCloudReleases({ proxyUrl: settings?.netProxyUrl || '' });
      return cloudReleases;
    }

    async function runUpdateCheck({ forceRefresh = false } = {}) {
      const seq = ++checkSeq;
      if (view.isTutorialMode?.()) {
        updateState = {
          status: 'revision_unknown',
          transition: '',
          branches: [],
          target: null,
          branch: '',
          actionable: false,
          reason: 'no-remote',
          errorDetail: '',
        };
        repaintUpdateBlock();
        return;
      }
      updateState = { ...updateState, status: 'checking', errorDetail: '' };
      repaintUpdateBlock();
      try {
        const canNativeUpdate = !!(host.isPlugin && supportsNativeUpdate(host.platform));
        if (canNativeUpdate && (forceRefresh || cachedHostGit === null)) {
          let git = await actions.hostExtensionGit?.(selfExtName, { global: false });
          if (!git || git.ok === false) {
            const globalGit = await actions.hostExtensionGit?.(selfExtName, { global: true });
            if (globalGit && globalGit.ok) git = globalGit;
          }
          cachedHostGit = (git && git.ok !== false) ? git : false;
        }
        const git = cachedHostGit || null;

        if (ring === 'dev') {
          if (!canNativeUpdate || !git) {
            await ensureCloudForCompare(forceRefresh);
          }
          if (seq !== checkSeq) return;
          const evaluated = evaluateRingUpdate({
            ring: 'dev',
            localVersion: APP_VERSION,
            localCommit: APP_COMMIT,
            isDevBuild: APP_VERSION_KIND === 'dev',
            gitVersion: git?.version || null,
            branches: git?.branches || [],
            localCommits,
            cloudCommits,
            compareState,
          });
          updateState = { ...evaluated, errorDetail: '' };
        } else {
          const releases = await ensureCloudReleases(forceRefresh);
          if (seq !== checkSeq) return;
          const evaluated = evaluateRingUpdate({
            ring,
            localVersion: APP_VERSION,
            localCommit: APP_COMMIT,
            isDevBuild: APP_VERSION_KIND === 'dev',
            gitVersion: git?.version || null,
            branches: git?.branches || [],
            releases,
            localCommits,
            cloudCommits,
            compareState,
          });
          updateState = { ...evaluated, errorDetail: '' };
        }
      } catch (err) {
        if (seq !== checkSeq) return;
        const cleanErr = sanitizeMultilineText(scrubUrlCredentials(err?.message || String(err)));
        updateState = {
          status: 'error',
          transition: '',
          branches: [],
          target: null,
          branch: updateState.branch || '',
          actionable: false,
          reason: 'error',
          errorDetail: cleanErr || t('updCenter.checkFailed'),
        };
      }
      repaintUpdateBlock();
    }

    async function ensureCloudForCompare(force = false) {
      if (!force && Array.isArray(cloudCommits)) return;
      try {
        cloudCommits = await fetchCloudCommits({ proxyUrl: settings?.netProxyUrl || '' });
      } catch {
        cloudCommits = null;
      }
      recomputeCompare();
    }

    function bindUpdateActions() {
      const laterBtn = document.getElementById('upd-later');
      if (laterBtn) {
        laterBtn.onclick = () => {
          persistUpdateRing(ring);
          view.closeModal();
        };
      }

      const recheckBtn = document.getElementById('upd-recheck');
      if (recheckBtn) recheckBtn.onclick = () => { void runUpdateCheck({ forceRefresh: true }); };

      const updateBtn = document.getElementById('upd-update-now');
      if (updateBtn) {
        updateBtn.onclick = () => {
          if (view.isTutorialMode?.()) {
            view.toast(t('tutorial.guard.blockedMsg', { action: t('tutorial.act.updateExtension') }) + ' · ' + t('tutorial.guard.blockedHint'));
            return;
          }
          if (updateBusy) return;
          updateBusy = true;
          updateState = { ...updateState, status: 'running', errorDetail: '' };
          repaintUpdateBlock();
          /* 走插件内统一更新通道并传入目标轨道的真实 ref（tag 或开发分支）；成功后提示刷新。 */
          void (async () => {
            let ok = false;
            let errMsg = '';
            try {
              const res = await actions.updateSelf?.({
                ring,
                targetRef: String(updateState.target?.targetRef || '').trim(),
                targetTag: String(updateState.target?.tagName || updateState.target?.tag || '').trim(),
              });
              ok = !!(res && res.ok);
              if (!ok && res?.error) errMsg = String(res.error);
            } catch (e) {
              ok = false;
              errMsg = e?.message || String(e);
            }
            updateBusy = false;
            updateState = {
              ...updateState,
              status: ok ? 'completed' : 'error',
              errorDetail: ok ? '' : sanitizeMultilineText(scrubUrlCredentials(errMsg)),
            };
            repaintUpdateBlock();
            if (ok) view.toast(t('updCenter.updated'));
            else view.toast(t('updCenter.updateFailed'));
          })();
        };
      }

      const ringTabs = document.getElementById('upd-ring');
      if (ringTabs) {
        ringTabs.onclick = (e) => {
          if (updateBusy) return;
          const btn = e.target.closest('[data-upd-ring]');
          if (!btn) return;
          const next = normalizeRing(btn.dataset.updRing);
          if (!next || next === ring) return;
          ring = next;
          persistUpdateRing(ring);
          void runUpdateCheck();
        };
      }
    }

    /** 记住通道选择（不是更新动作，仅偏好）。 */
    function persistUpdateRing(value) {
      if (view.isTutorialMode?.()) return;
      try {
        settings.updateRing = normalizeRing(value) || 'release';
        saveSettings(settings);
      } catch { /* 存储不可用则只用本次会话 */ }
    }

    bindUpdateActions();
    void runUpdateCheck();
    void ensureCloudForCompare().then(() => repaintUpdateBlock());

    if (source === 'cloud') {
      void switchSource('cloud');
    }
  }

  function buildCurrentWhatsNewPayload({ force = false } = {}) {
    const locale = typeof getLocale === 'function' ? getLocale() : 'zh-CN';
    const changelog = resolveBundledChangelog(locale);
    const seen = force ? { lastSeenVersion: null, lastSeenRevision: null } : readSeenIdentity();
    return evaluateWhatsNew({
      seen,
      current: {
        version: APP_VERSION,
        revision: APP_COMMIT,
        kind: APP_VERSION_KIND,
      },
      changelog,
      commits: changelogCommits(),
      enabled: force ? true : settings.showChangelogOnUpdate !== false,
      commitsHeading: t('whatsNew.recentCommitsHeading'),
    });
  }

  function openWhatsNew({ auto = false } = {}) {
    const { payload, silentSync } = buildCurrentWhatsNewPayload({ force: !auto });
    if (silentSync && !view.isTutorialMode?.()) {
      markSeenIdentity(silentSync);
      return;
    }
    if (!payload?.show) return;
    void showWhatsNewModal(payload, {
      t,
      showNeverOption: auto,
      onAck: ({ disableAuto }) => {
        if (!view.isTutorialMode?.()) {
          markSeenIdentity({ version: APP_VERSION, revision: APP_COMMIT });
        }
        if (disableAuto) {
          settings.showChangelogOnUpdate = false;
          saveSettings(settings);
          view.applySettings?.(settings);
        }
      },
      onOpenUpdateCenter: () => {
        openChangelog({ auto: false });
      },
    });
  }

  function maybeShowChangelog() {
    if (!settings.showChangelogOnUpdate) return;
    const { payload, silentSync } = buildCurrentWhatsNewPayload({ force: false });
    if (silentSync && !view.isTutorialMode?.()) {
      markSeenIdentity(silentSync);
      return;
    }
    if (!payload?.show) return;
    setTimeout(() => openWhatsNew({ auto: true }), 450);
  }

  /** 读取当前设置弹窗里的「问题报告」字段（token 从专用 localStorage 读，不进 settings）。 */
  function readIssueForm(body) {
    const val = (key) => {
      const el = body?.querySelector?.('[data-setting="' + key + '"]');
      return el && typeof el.value === 'string' ? el.value.trim() : '';
    };
    const checked = (key) => {
      const el = body?.querySelector?.('[data-setting="' + key + '"]');
      return !!el && el.checked === true;
    };
    const logsEl = body?.querySelector?.('[data-setting="issueIncludeLogs"]');
    return {
      title: val('issueTitle'),
      description: val('issueDescription'),
      steps: val('issueSteps'),
      owner: val('issueOwner'),
      repo: val('issueRepo'),
      /* 强制前置勾选：与设置面板 refreshIssuePrereqs 同一选择器、同一取值，供提交路径兜底校验。 */
      prereqs: { docs: checked('issuePrereqDocs'), search: checked('issuePrereqSearch') },
      includeLogs: (typeof logsEl?.checked === 'boolean')
        ? logsEl.checked
        : (settings.issueIncludeLogs !== false),
      /* 日志级别/条数：读下拉原始语义值，映射交由 composeIssueReport 与面板统计同源处理。 */
      logLevel: val('issueLogLevel'),
      logCount: val('issueLogCount'),
      /* #issue-token 节点已从 DOM 删除：令牌只走 readGithubToken() 专用 localStorage 回退。 */
      token: readGithubToken(),
    };
  }

  /** 采集 + 组装脱敏报告全文；失败抛可读错误（G-34 不静默）。 */
  async function composeIssueReport(form) {
    let env;
    try {
      env = await collectReportEnv();
    } catch (err) {
      throw new Error(t('issue.collectFailed', { msg: err?.message || String(err) }));
    }
    /* 与设置面板统计同源：级别/条数经同一归一化 + 映射表透传，保证预览/提交与统计一致。 */
    const p = normalizeIssueLogParams(form.logLevel, form.logCount);
    const md = buildReportMarkdown({
      env,
      userInput: { title: form.title, description: form.description, steps: form.steps },
      includeLogs: form.includeLogs,
      logLevel: ISSUE_LEVEL_TO_REPORT[p.level],
      logCount: p.count,
    });
    /* 预览与提交同源单一出口（铁律 5）：只在此处脱敏一次，两条路径都消费 safe。 */
    return previewRedacted(md);
  }

  /** 预览模式模块级状态：同一会话内记住用户上次选的是原文还是渲染预览。 */
  let issuePreviewMode = 'raw';

  /** 依据当前模式生成预览正文 HTML；原文走逐字转义，预览走安全 Markdown 子集。 */
  function issuePreviewBody(safe) {
    const rendered = issuePreviewMode === 'rendered';
    const cls = rendered ? 'issue-report-preview issue-report-preview-rendered' : 'issue-report-preview';
    const body = rendered ? renderMarkdownSafe(safe) : escapeHtml(safe);
    const tag = rendered ? 'div' : 'pre';
    return trustedStaticMarkup('<' + tag + ' class="' + cls + '">' + body + '</' + tag + '>');
  }

  /** 生成原文 / 预览切换按钮组；当前模式带 accent 高亮。 */
  function issuePreviewToggle() {
    const rawCls = issuePreviewMode === 'raw' ? 'btn accent' : 'btn';
    const renderedCls = issuePreviewMode === 'rendered' ? 'btn accent' : 'btn';
    return trustedStaticMarkup(
      '<div class="issue-report-preview-toggle">'
      + '<button type="button" class="' + rawCls + '" data-issue-preview-mode="raw">'
      + escapeHtml(t('issue.previewRaw')) + '</button>'
      + '<button type="button" class="' + renderedCls + '" data-issue-preview-mode="rendered">'
      + escapeHtml(t('issue.previewRendered')) + '</button>'
      + '</div>'
    );
  }

  /** 预览：openModal 承载全文预览，支持原文 / 渲染切换；逐字转义或安全渲染后再注入。 */
  async function previewIssueReport(body) {
    const form = readIssueForm(body);
    if (!form.title) { view.toast(t('issue.missingTitle')); return; }
    let safe;
    try { safe = await composeIssueReport(form); }
    catch (err) { view.toast(err?.message || t('issue.collectFailed')); return; }
    view.openModal(
      t('issue.previewTitle'),
      t('issue.privacyWarning'),
      [issuePreviewToggle(), '<div id="issue-preview-body">' + issuePreviewBody(safe) + '</div>'],
      [
        { label: t('modal.close'), primary: true, onClick: () => view.closeModal?.() },
      ],
    );
    /* 切换按钮绑定：在 openModal 注入 #modal-extra 后立即挂 click，切换仅重绘正文。 */
    document.querySelectorAll('[data-issue-preview-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-issue-preview-mode');
        if (mode !== 'raw' && mode !== 'rendered') return;
        issuePreviewMode = mode;
        const host = document.getElementById('issue-preview-body');
        // dom-injection-guard:allow 正文经 issuePreviewBody 内 escapeHtml / 安全渲染器逐段转义，且报告已 previewRedacted 脱敏
        if (host) host.innerHTML = issuePreviewBody(safe);
        document.querySelectorAll('[data-issue-preview-mode]').forEach((b) => {
          const active = b.getAttribute('data-issue-preview-mode') === mode;
          b.className = active ? 'btn accent' : 'btn';
        });
      });
    });
  }

  /** 提交：二次确认 + 全文预览可见 + 隐私警示；失败 toast 如实报错。 */
  async function submitIssueReport(body) {
    const form = readIssueForm(body);
    /* 前置勾选是提交门禁第一道：未勾直接拦截 + 提示，先于标题/仓库/令牌校验。 */
    if (!issuePrereqsMet(form.prereqs)) {
      const items = issuePrereqsMissing(form.prereqs).map((k) => t('issue.prereq.' + k)).join(' / ');
      view.toast(t('issue.prereqHint', { items }));
      return;
    }
    if (!form.title) { view.toast(t('issue.missingTitle')); return; }
    if (!form.owner || !form.repo) { view.toast(t('issue.missingOwnerRepo')); return; }
    if (!form.token) { view.toast(t('issue.missingToken')); return; }
    let safe;
    try { safe = await composeIssueReport(form); }
    catch (err) { view.toast(err?.message || t('issue.collectFailed')); return; }
    const preview = '<pre class="issue-report-preview">' + escapeHtml(safe) + '</pre>';
    const doSubmit = async () => {
      /* 令牌只在确认后写专用 localStorage，绝不进 settings / settings.json。 */
      if (typeof form.token === 'string' && form.token) writeGithubToken(form.token);
      try {
        const result = await submitToGitHub({
          owner: form.owner,
          repo: form.repo,
          title: form.title,
          body: safe,
          token: form.token,
        });
        view.closeModal?.();
        view.toast(t('issue.submitSuccess', { url: result?.html_url || '' }));
      } catch (err) {
        view.toast(t('issue.submitFailed', { msg: err?.message || String(err) }));
      }
    };
    view.openModal(
      t('issue.confirmTitle'),
      t('issue.confirmBody'),
      [preview, '<div class="ext-note">' + t('issue.privacyWarning') + ' · ' + t('issue.tokenStorageHint') + '</div>'],
      [
        { label: t('modal.cancel'), onClick: () => view.closeModal?.() },
        { label: t('issue.confirmSubmit'), primary: true, onClick: () => { void doSubmit(); } },
      ],
    );
  }

  function openSettings() {
    openSettingsAt(null);
  }

  /**
   * 打开设置视图，可选地直接展开并聚焦某个分组。
   *
   * 「日志面板 → 推荐优先在 GitHub 提交」必须能**一步跳到问题报告区块**，
   * 而不是把用户丢在设置首页让他自己找。分组展开用 `set-group[open]`
   * （DOM 原生 details，零脚本依赖），滚动与聚焦走 scrollIntoView。
   *
   * @param {string|null} group 分组 key（如 `issue`）；null 表示默认全部收起态
   */
  function openSettingsAt(group) {
    view.openSettingsView(buildSettingsHtml(settings), {
      onSave: (body) => {
        if (view.isTutorialMode?.()) {
          view.toast(t('tutorial.guard.blockedMsg', { action: t('tutorial.act.settingsSave') }) + ' · ' + t('tutorial.guard.blockedHint'));
          view.backToWorkbench();
          return;
        }
        /* base 传入当前设置：只覆盖对话框里存在的控件，Git 账号 / 安装登记等原样保留。 */
        Object.assign(settings, readSettings(body, settings));
        /* token 铁律：PAT 只写专用 localStorage，绝不进入 settings / settings.json。
           令牌不在本面板手填（#issue-token 已删），由 doSubmit 在提交确认时写专用存储。 */
        saveSettings(settings);
        logger.setLevel(settings.logLevel || 'warn');
        view.applySettings?.(settings);
        view.backToWorkbench();
        view.toast(t('settings.saved'));
      },
      onAction: async (name, el) => {
        if (name === 'changelog') { openChangelog({ auto: false }); return; }
        if (name === 'issue-preview') { await previewIssueReport(el?.closest?.('#settings-body') || document); return; }
        if (name === 'issue-submit') {
          if (view.isTutorialMode?.()) {
            view.toast(t('tutorial.guard.blockedMsg', { action: t('tutorial.act.issueSubmit') }) + ' · ' + t('tutorial.guard.blockedHint'));
            return;
          }
          await submitIssueReport(el?.closest?.('#settings-body') || document);
          return;
        }
        if (name === 'plugin-export') {
          if (view.isTutorialMode?.()) {
            view.toast(t('tutorial.guard.blockedMsg', { action: t('tutorial.act.pluginExport') }) + ' · ' + t('tutorial.guard.blockedHint'));
            return;
          }
          const includeCredentials = !!document.querySelector('#set-include-creds')?.checked;
          const includeOAuth = includeCredentials && !!document.querySelector('#set-include-oauth')?.checked;
          const data = buildPluginData({ includeCredentials, includeOAuth });
          const ok = downloadPluginData(data);
          view.toast(ok
            ? (includeCredentials
              ? t('settings.dataExportedCreds', { n: data.settings.gitAccounts.length })
              : t('settings.dataExported'))
            : t('settings.dataBadFile'));
          return;
        }
        if (name === 'plugin-import') {
          if (view.isTutorialMode?.()) { view.toast(t('settings.dataImportTutorial')); return; }
          const file = await pickJsonFile();
          if (!file) return;
          let data = null;
          try { data = JSON.parse(await file.text()); } catch { data = null; }
          if (!isPluginData(data)) { view.toast(t('settings.dataBadFile')); return; }
          const accounts = Array.isArray(data.settings?.gitAccounts) ? data.settings.gitAccounts.length : 0;
          view.openModal(t('settings.dataImportTitle'), t('settings.dataImportDesc', { accounts }), [], [
            { label: t('modal.cancel'), onClick: () => view.closeModal?.() },
            { label: t('settings.dataImport'), primary: true, onClick: () => {
              const res = applyPluginData(data);
              if (!res.ok) { view.toast(t('settings.dataBadFile')); return; }
              Object.assign(settings, loadSettings());
              logger.setLevel(settings.logLevel || 'warn');
              view.applySettings?.(settings);
              view.toast(t('settings.dataImport'));
              setTimeout(() => location.reload(), 600);
            } },
          ]);
        }
        if (name === 'plugin-git-clean') {
          if (view.isTutorialMode?.()) {
            view.toast(t('tutorial.guard.blockedMsg', { action: t('tutorial.act.deleteExtension') }) + ' · ' + t('tutorial.guard.blockedHint'));
            return;
          }
          const ok = await confirmDialog(t('extmgr.gitCleanTitle') + '？\n' + t('extmgr.gitCleanSettingsDesc'));
          if (!ok) return;
          const cur = loadSettings();
          cur.gitInstalls = [];
          cur.gitAutoUpdateRules = {};
          saveSettings(cur);
          Object.assign(settings, cur);
          view.applySettings?.(cur);
          view.toast(t('extmgr.gitCleanDone'));
        }
      },
    });
    /* 「一步跳到问题报告」：分组是原生 `<details data-group>`，
       这里直接置 open 再滚动到底，不依赖任何第三方锚点机制。 */
    if (group) {
      try {
        const node = document.querySelector('#settings-body .set-group[data-group="' + group + '"]');
        if (node) {
          node.open = true;
          node.scrollIntoView({ block: 'start' });
          const firstField = node.querySelector('input,textarea,select,button');
          if (firstField && typeof firstField.focus === 'function') firstField.focus({ preventScroll: true });
        }
      } catch { /* 分组不存在时保持默认展开态，不阻断设置视图 */ }
    }
  }

  const lanActions = {
    generate: () => lanPanel?.generate(),
    applyAnswer: (code) => lanPanel?.applyAnswer(code),
    acceptOffer: (code) => lanPanel?.acceptOffer(code),
    retry: () => lanPanel?.retry(),
    cancel: () => lanPanel?.cancel(),
    abandon: () => lanPanel?.abandon(),
    peerGenerate: () => lanPanel?.peerGenerate(),
    peerConnect: (code) => lanPanel?.peerConnect(code),
    peerDisconnect: (deviceId) => lanPanel?.peerDisconnect(deviceId),
    peerSend: (deviceId) => lanPanel?.peerSend(deviceId),
    peerEnqueueSelected: (deviceIds) => {
      const pkgIds = [...(view.getState().selectedPkgs || [])];
      return lanPanel?.enqueueToPeers?.(deviceIds, pkgIds);
    },
    peerSendAll: () => lanPanel?.peerSendAll?.(),
    getLocalDevice: () => lanPanel?.getLocalDevice?.(),
    setMode: (mode) => lanPanel?.setMode(mode),
    getNetworkConfig: () => lanPanel?.getNetworkConfig(),
    saveNetworkConfig: (patch) => lanPanel?.saveNetworkConfig(patch),
  };

  const actions = {
      onProgress: setQueueProgress,
      activity: (opts) => recordActivity(opts),
      fetch: enqueueHostPull,
      generate,
      restore: enqueueRestore,
      /* 导出区「布局不匹配」判据（视图直读，避免把 canRestoreLayout 再复制一份）：
         返回逐包的 `{ id, ok, reasonKey, sameFamily }`，视图据此禁用不匹配项并给出
         「先去导入区转换」的跳转入口。整包与分项两种能力都不可用时额外带上宿主原因。 */
      restoreEligibility: (ids) => {
        const matrix = hostRestoreMatrix(host.platform);
        const list = Array.isArray(ids) ? ids : [...(view.getState().selectedPkgs || [])];
        return list.map((id) => {
          const pkg = pkgById(id);
          if (!pkg) return { id, ok: false, reasonKey: 'toast.selectExportPack' };
          if (!host.isPlugin) return { id, ok: false, reasonKey: 'pluginOnlyHint' };
          if (!matrix.bulkRestore && !matrix.itemRestore) {
            return { id, ok: false, reasonKey: matrix.reasonKey || 'restore.incompatible.needConvert', hostBlocked: true };
          }
          const layout = pkg.declaredLayout || pkg.metadata?.layout || '';
          const verdict = canRestoreLayout(host.platform, layout);
          if (!verdict.ok) {
            return {
              id,
              ok: false,
              layout,
              reasonKey: (!layout || layout === 'unknown')
                ? 'restore.incompatible.unknownLayout'
                : NEED_CONVERT_REASON,
              // 跨族/未知布局 ⇒ 唯一出路是先转换；视图据此显示「去导入区」的跳转。
              needConvert: true,
            };
          }
          const confirm = needsSameFamilyConfirmation(host.platform, layout);
          return {
            id,
            ok: true,
            layout,
            mode: matrix.bulkRestore ? 'bulk' : 'item',
            sameFamily: verdict.sameFamily,
            reasonKey: confirm.required ? confirm.reasonKey : '',
          };
        });
      },
      /* 「去导入区」入口：只切区，不选中、不删除，任何在途任务都不受影响。 */
      gotoImportZone: () => { view.setZone('import'); return true; },
      copyBack,
      deleteSelected,
      download: downloadSelected,
      libraryExport: exportLibrary,
      taskPause: () => conversionRunner?.pause(),
      taskResume: resumePaused,
      taskAbort: () => conversionRunner?.abort(),
      queuePause: (id) => queuePause(id),
      queueResume: (id) => queueResume(id),
      queueAbort: (id) => queueAbort(id),
      queueMove: (id, delta) => queueMove(id, delta),
      queueRemove: (id) => queueRemove(id),
      pendingDownload: downloadPending,
      pendingStash: stashPending,
      pendingRemove: (id) => exportQueue.remove(id),
      pendingClear: () => exportQueue.clear(),
      reportDownload: downloadReport,
      exportAssetList,
      openExtensionManifest: async (pkgId) => {
        const pkg = pkgById(pkgId);
        if (!pkg?.extManifest?.length) { view.toast(t('toast.noExtensionManifest')); return; }
        // 扩展相关入口统一收进内联「扩展管理」，不再弹浮层。
        view.openExtensionManager(pkg.extManifest);
      },
      /* 包内清理（2026-11-15 用户裁定：**只做减法**）——从数据包移除选中的扩展
         （实体条目 + 私有清单条目），重建 zip 并原位替换存储记录。
         keepManifest=true 时为「转成清单」：删实体、留清单（无清单文件时用包清单缓存补建）。 */
      prunePackageExtensions: async (pkgId, names, opts = {}) => {
        const pkg = pkgById(pkgId);
        if (!pkg) throw new Error('package not found');
        const blob = await blobOf(pkg);
        if (!blob) throw new Error('package blob not found');
        const res = await prunePackageExtensions(blob, names, {
          keepManifest: !!opts.keepManifest,
          manifestSeed: Array.isArray(pkg.extManifest) ? pkg.extManifest : [],
        });
        if (res.blob === blob || (!res.removedFiles && !res.removedManifest)) {
          return { removedFiles: 0, removedManifest: 0 };
        }
        const record = await getFile(pkgId);
        await deleteFile(pkgId);
        const preservedLayout = (record?.layout && record.layout !== 'unknown')
          ? record.layout
          : (pkg.declaredLayout || (pkg.host === 'luker' ? 'l' : (pkg.host || 'unknown')));
        await saveFile({
          id: pkgId,
          name: record?.name || pkg.name,
          size: res.blob.size,
          blob: res.blob,
          layout: preservedLayout,
          role: record?.role || 'source',
          origin: record?.origin,
          group: record?.group ?? null,
          metadata: { ...(record?.metadata || {}), prunedExtensions: Date.now() },
        });
        pkg.blob = res.blob;
        pkg.mb = res.blob.size / (1024 * 1024);
        pkg.size = fmtMB(pkg.mb);
        if (res.manifest) pkg.extManifest = res.manifest.extensions || [];
        else pkg.extManifest = [];
        state.nodesById.delete(pkgId);
        for (const key of [...state.planCache.keys()]) {
          if (key.startsWith(pkgId + '::')) state.planCache.delete(key);
        }
        await syncPackages();
        logger.info(t('extmgr.pkgPrunedLog', { files: res.removedFiles, manifest: res.removedManifest }));
        return { removedFiles: res.removedFiles, removedManifest: res.removedManifest };
      },
      installExtensions: async (entries) => (host.platform === 'standalone'
        ? installExtensionsIntoPackage(entries, {
          onEntry: (entry) => view.extEntryUpdate(entry),
          onLog: (line) => view.extLogAppend(line),
        })
        : installExtensionBatch(entries, {
          onEntry: (entry) => view.extEntryUpdate(entry),
          onLog: (line) => view.extLogAppend(line),
        })),
      /* 本插件自身更新（更新中心用）。
         走与「已装扩展逐条更新」**同一条统一通道**：
         有远端地址 → installExtensions 的安装并覆盖（可保留分支）；
         无远端地址 → 宿主原生 updateExtension 端点。
         刻意不在此处另写 git 逻辑，避免出现第二条更新路径。 */
      updateSelf: async (opts = {}) => {
        const name = resolveSelfExtensionName();
        let isGlobal = false;
        let git = null;
        try { git = await readHostExtensionGit(name, { global: false }); } catch { git = null; }
        if (!git || git.ok === false) {
          try {
            const globalGit = await readHostExtensionGit(name, { global: true });
            if (globalGit && globalGit.ok) { git = globalGit; isGlobal = true; }
          } catch { /* fallback */ }
        }
        const remoteUrl = String(git?.version?.remoteUrl || '').trim();
        const currentBranch = String(git?.version?.currentBranchName || '').trim();
        const requestedRef = String(opts?.targetRef || opts?.targetTag || '').trim();
        const targetRef = requestedRef || (currentBranch && currentBranch !== 'HEAD' ? currentBranch : 'main');
        if (remoteUrl) {
          const items = await (host.platform === 'standalone'
            ? installExtensionsIntoPackage([{ url: remoteUrl, branch: targetRef, ref: targetRef, replace: true }], {
              onEntry: (entry) => view.extEntryUpdate(entry),
              onLog: (line) => view.extLogAppend(line),
            })
            : installExtensionBatch([{ url: remoteUrl, branch: targetRef, ref: targetRef, replace: true }], {
              onEntry: (entry) => view.extEntryUpdate(entry),
              onLog: (line) => view.extLogAppend(line),
            })) || [];
          const failed = items.find((r) => r && r.status !== 'ok');
          return { ok: !failed, error: failed?.error || '', ref: targetRef };
        }
        return updateExtensionViaHost(name, isGlobal);
      },
      listHostExtensions: () => listHostExtensions(host.platform),
      hostIdentity: () => (!host.isPlugin ? Promise.resolve({ ok: false, reason: 'standalone' }) : readHostIdentity()),
      listServerPlugins: () => (!host.isPlugin ? Promise.resolve({ ok: false, plugins: [], reason: 'standalone' }) : listServerPlugins()),
      /* 服务端插件管理（管理员；Luker users-admin 端点，2026-11-15 用户裁定接入） */
      serverPluginUpdate: (dir) => serverPluginUpdate(dir),
      serverPluginDelete: (dir) => serverPluginDelete(dir),
      serverPluginInstallDeps: (dir) => serverPluginInstallDeps(dir),
      serverPluginInstall: (url) => serverPluginInstall(url),
      hostExtensionGit: (name, opts) => readHostExtensionGit(name, opts),
      packageGit: (pkgId, name) => readPackageGit(pkgId, name),
      deleteExtension: (name, isGlobal) => deleteExtensionViaHost(name, isGlobal),
      updateExtension: (name, isGlobal) => updateExtensionViaHost(name, isGlobal),
      moveExtension: (name, source, destination) => moveExtensionViaHost(name, source, destination),
      backupSelectedToCloud: enqueueCloudBackup,
      autoBackup: enqueueAutoBackup,
      /* 备份计划（`backups` store）：视图只读快照 + 触发保存，写盘一律走这里，
         保证「修剪偏好 / 目标 / 云端参数」只有一份真源（`src/core/backup-plans.js` 归一）。 */
      listBackupPlans: async () => refreshBackupPlans(),
      saveBackupPlan: async (plan) => {
        const normalized = normalizeBackupPlan(plan, Date.now);
        const ok = await saveBackupPlan(normalized);
        await refreshBackupPlans();
        return { ok, plan: normalized };
      },
      getActiveDropPrefixes: () => resolveActiveDropPrefixes(),
      getProtectedPrefixes: () => protectedPrunePrefixes(),
      runBackupPlan: async (id) => {
        const plan = state.backupPlans.find((p) => p?.id === id);
        if (!plan) return { ok: false, reason: 'not-found' };
        const status = await executeBackupPlan(plan);
        await persistPlanResult(plan, { status: status === 'done' ? 'success' : 'failed', at: Date.now(), reason: status });
        return { ok: status === 'done', status };
      },
      getBackupPlanState: () => state.backupPlanState,
      /* 扩展自动更新：视图侧只负责渲染规则行，调度与总开关判定在
         `src/app/auto-update-scheduler.js`（审计缺口 4/5）。 */
      restartAutoUpdateScheduler: () => {
        if (!autoUpdateScheduler) return null;
        return autoUpdateScheduler.schedule();
      },
      importCloudPack,
      lan: lanActions,
      settings: openSettings,
      /** 日志面板「推荐优先在 GitHub 提交」→ 一步跳到设置页的问题报告分组。 */
      openIssueReporter: () => openSettingsAt('issue'),
      /**
       * 存储审查面板的数据源：两侧共用同一 UI 与契约，这里只按 source 分流。
       * 非 Luker 宿主显式返回 unavailable，面板如实显示「未提供」，不伪造空数据。
       */
      storageInspector: async (source, path) => {
        if (source === 'host') {
          if (!hostStorageInspectCapability(host.platform).supported) return { unavailable: true };
          return fetchHostStorageInspect(path);
        }
        return browserStorageProvider.fetch(path);
      },
      uploadRequest: () => root.querySelector('#file-input')?.click(),
      /**
       * 体检（用户裁定入口）：包卡按钮 → blobOf(pkg) → inspectPackage → 模态。
       * 外部文件 → 独立 input，不调用 saveFile、不入库。
       */
      inspectPackage: async (id) => {
        const pkg = pkgById(id);
        if (!pkg) return;
        const blob = await blobOf(pkg);
        if (!blob) { view.toast(t('inspect.readFailed')); return; }
        const targetLayout = targetCodeOf(view.getState().target);
        try {
          /* 注入规划器与动作表（跨模块接力，impl-core-isolation 交付）：
             `inspect.js` 已切断对 `plan-preview.js` 的静态 import（否则构成
             entry-planner → inspect → plan-preview 循环），E 层可转换性改由调用方注入。
             不注入不会误报成功，只是「可转换性未评估」——但既然本文件已同时持有两者，
             接线一行就能让体检报告给出真实结论。 */
          const report = await inspectPackage(blob, { targetLayout, generatePlan, actions: ACTIONS });
          // Vue 模态为主路径；原生 dialog 仅作为 Vue 不可用时的降级兜底（两态互斥，禁止双弹）。
          let handle = null;
          try {
            const vue = await loadVueModules();
            // mountInspectModal 为异步：拿到句柄才算 Vue 真挂载成功，null/异常即降级。
            if (vue.mountInspectModal) {
              handle = await vue.mountInspectModal({
                getReport: () => report,
                onClose: () => { try { view.closeInspectReport?.(); } catch { /* 忽略 */ } },
              });
            }
          } catch (err) { console.warn('[vue-mount] inspect modal mount skipped:', err?.message || err); }
          if (handle) {
            inspectMountHandle = handle;
          } else {
            view.showInspectReport(report);
          }
        } catch (err) {
          logger.error(`${t('inspect.readFailed')}: ${err?.message || err}`);
          view.toast(t('inspect.readFailed'));
        }
      },
      uploadPrivate,
      privateFiles: {
        list: () => loadPrivateFiles(),
        verify: async () => {
          const entries = loadPrivateFiles();
          if (!entries.length) return { ok: true, verified: {} };
          const result = await verifyUserFiles(entries.map((entry) => entry.path), { platform: hostKey });
          if (!result.ok) {
            logger.error(t('priv.verifyFailed') + `: ${result.detail || result.reason}`);
            return { ok: false };
          }
          return { ok: true, verified: result.verified || {} };
        },
        remove: async (path) => {
          const result = await deleteUserFile(path, { platform: hostKey });
          if (!result.ok) {
            logger.error(t('priv.deleteFailed') + `: ${result.detail || result.reason}`);
            return { ok: false };
          }
          removePrivateFile(path);
          return { ok: true };
        },
      },
      onActivePackage: (id) => {
        // 先切换/刷新视图（若调用方已完成多选累加则保持 activePkgs，避免把 2–4 图并排压回单选），再后台补扫描。
        const curActive = view.getState().activePkgs;
        if (!(curActive instanceof Set) || !curActive.has(id) || curActive.size <= 1) {
          view.setActivePackage(id);
        } else {
          view.renderAll?.();
        }
        return ensurePlan(id).then((plan) => {
          const afterActive = view.getState().activePkgs;
          if (plan && view.getState().source?.pkgId === id) {
            view.setActivePackage(id);
          } else if (plan && afterActive instanceof Set && afterActive.has(id)) {
            view.renderAll?.();
          }
          return plan;
        });
      },
      onTargetChange: (name) => {
        const active = state.packages.find((p) => view.getState().source?.pkgId === p.id);
        if (active) ensurePlan(active.id, name).then(() => view.setActivePackage(active.id));
      },
      onTutorialExit: async () => {
        await loadRealData();
        await syncPackages();
        const active = state.packages.find((p) => p.zone === 'import') || state.packages[0];
        if (active) view.setActivePackage(active.id);

  maybeShowChangelog();
      },
      close: () => {
        const overlay = document.getElementById('st-converter-modal-overlay');
        if (overlay) overlay.style.display = 'none';
      },
  };

  const view = createWorkbenchView({
    qr,
    actions,
  });

  /* issue 网页提交二次确认复用工作台 #confirm-dialog；每次提交必弹，无跳过配置。 */
  setIssueModalApi({ openModal: (...args) => view.openModal(...args), closeModal: () => view.closeModal?.() });

  conversionRunner = createConversionRunner({
    getTaskManager,
    runConversionTask,
    view,
    logger,
    t,
    opfs: { tmpHandle: opfsTmpHandle, handleToFile: opfsHandleToFile, cleanup: opfsTmpCleanup },
  });
  /* 数据包恢复出来的扩展清单统一进「扩展管理 → 宿主 → 安装扩展」，不再弹独立安装浮层。 */
  setExtensionManifestSink(({ entries } = {}) => {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return;
    view.openExtensionManager(list);
  });
  unsubscribeExportQueue = exportQueue.subscribe(() => view.setPendingExports(exportQueue.items));
  view.setPendingExports(exportQueue.items);
  if (pendingResume) view.setTask({ state: 'paused', label: pendingResume.name || '' });

  // 宿主原生导出优先：在途的插件拉取立即让路（可取消的只有插件自己的请求）。
  unsubscribeNativeExportWatch = watchNativeExportStart(() => {
    if (!activePullAbort) return;
    activePullAbort.abort();
    if (!hostToast(t('toast.hostExportBusy'))) view.toast(t('toast.hostExportBusy'));
  });

  unsubscribeLogger = logger.subscribe((entry) => {
    // 透传完整 entry，保留 detail / id / timeMs，导出后仍可精确溯源。第三参数对旧视图向后兼容（可选）。
    view.pushLog(entry.level, entry.message, {
      id: entry.id,
      timeMs: entry.timeMs,
      detail: entry.detail,
      /* 结构化字段：失败提示与日志行靠同一 correlationId 互相定位。 */
      correlationId: entry.correlationId,
      errorCode: entry.errorCode,
      stage: entry.stage,
      entryName: entry.entryName,
    });
  });

  /* 反馈渠道与文档坐标注入（用户明令：UI 层禁止硬编码任何 Discord / GitHub 地址）。
     数据全部来自 core 单一真源：`resolveFeedbackChannels()` / `resolveUpstreamChannels()`。
     解析失败时 view 会如实渲染「未提供」并保留设置页 Issue 入口，不造假渠道。 */
  void (async () => {
    try {
      const { resolveFeedbackChannels } = await import('./src/core/upstream-resolver.js');
      /* 坐标复用「问题报告」那条唯一异步解析链（已有缓存与超时降级），
         不在这里另起一套 Git remote / GitHub API 探测。 */
      const coords = issueCoordsSnapshotSync();
      view.setGuideDocsCoords?.(coords);
      const snapshot = resolveFeedbackChannels({ coords });
      view.setFeedbackChannels?.(snapshot);
    } catch (err) {
      logger.debug(`[feedback] 渠道解析跳过: ${err?.message || err}`);
    }
  })();

  /* 显式命名的观测接缝（E2E 用）：与 `window.__stZipConverterDebug` 同一纪律——
     只暴露**只读**的视图入口，不暴露 token / 路径 / 内部状态对象本身；
     已存在同名对象时不覆盖（宿主或别的扩展可能占用）。 */
  globalErrorNotifyHook = (opts) => { try { view.notifyFailure?.(opts); } catch { /* 忽略 */ } };
  try {
    if (typeof window !== 'undefined' && !Object.prototype.hasOwnProperty.call(window, '__stptViewForTest')) {
      window.__stptViewForTest = Object.freeze({
        setTaskQueue: (items) => view.setTaskQueue(items),
        notifyFailure: (opts) => view.notifyFailure?.(opts),
        showErrorModal: (opts) => view.showErrorModal?.(opts),
        focusLogByCorrelation: (id) => view.focusLogByCorrelation?.(id),
        clearLogFocus: () => view.clearLogFocus?.(),
        getFeedbackChannels: () => view.getFeedbackChannels?.(),
        runFailureGuide: (el) => view.runFailureGuide?.(el),
      });
    }
  } catch { /* 只读接缝挂不上不影响主路径 */ }

  view.setHost(hostKey, host.isPlugin ? 'plugin' : 'web', { plMode: Boolean(host.plMode) });  if (!host.isPlugin && settings.webTheme) {
    try { applyWebTheme(settings.webTheme); } catch { /* 忽略 */ }
  }
  view.applySettings?.(settings);
  modalRefreshHook = () => {
    Object.assign(settings, loadSettings());
    if (!host.isPlugin && settings.webTheme) {
      try { applyWebTheme(settings.webTheme); } catch { /* 忽略 */ }
    }
    view.applySettings?.(settings);
  };
  view.setPrivateFiles(loadPrivateFiles());
  applyI18n(root);
  root.querySelector('#btn-locale')?.addEventListener('click', () => {
    setLocale(getLocale() === 'zh-CN' ? 'en-US' : 'zh-CN');
  });
  unsubscribeLocaleChange = onLocaleChange(() => { applyI18n(root); view.renderAll(); });
  try { view.setLibraryExport(probeChatStore().present); } catch { /* 外部库可选 */ }

  root.querySelector('#file-input')?.addEventListener('change', async (event) => {
    const files = [...(event.target.files || [])];
    event.target.value = '';
    await importFiles(files);
  });

  // 红队修复：#chart-card 是 root 的后代，drop 会冒泡到 root；同时注册两处会把同一批文件导入两次。
  // 只保留 root 监听，覆盖整页投放（含图表卡片）。
  root?.addEventListener('dragover', (event) => event.preventDefault());
  root?.addEventListener('drop', async (event) => {
    event.preventDefault();
    const files = [...(event.dataTransfer?.files || [])].filter((f) => f.name.toLowerCase().endsWith('.zip'));
    if (files.length) await importFiles(files);
  });

  installGitFetchInterceptor({ getAccounts: () => loadSettings().gitAccounts || [] });

  lanPanel = mountLanTransferPanel({
    view,
    getSendTargets,
    getSendTargetsByIds: async (pkgIds) => {
      const targets = [];
      for (const id of (pkgIds || [])) {
        const rec = await getFile(id);
        if (rec?.blob) targets.push(new File([rec.blob], rec.name || `${id}.zip`, { type: 'application/zip' }));
      }
      return targets;
    },
    onReceive: async (blob, name, meta = null) => {
      const file = new File([blob], name || `lan-${Date.now()}.zip`, { type: 'application/zip' });
      await importFiles([file], { remote: true, sourceDevice: meta });
    },
  });

  /* 注册为基础设施能力 transfer.pack@1（对齐 tavern-bridge-spec CapabilityBus 契约）。 */
  try {
    const capApi = Object.freeze({
      version: APP_VERSION,
      commit: APP_COMMIT,
      getDeviceIdentity: () => lanPanel?.getLocalDevice?.() || readOrCreateLocalDeviceIdentity(),
      getConnectedDevices: () => (lanPanel?.listPeers?.() || []).filter((p) => p.status === 'connected'),
      enqueueToDevices: (deviceIds, packIds) => lanPanel?.enqueueToPeers?.(deviceIds, packIds) || 0,
      sendAllQueued: () => lanPanel?.peerSendAll?.(),
      openWhatsNew: () => openWhatsNew({ auto: false }),
      openUpdateCenter: () => openChangelog({ auto: false }),
    });
    const bus = globalThis.__HOST_BRIDGE__?.capabilityBus || globalThis.__TAVERN_CAPABILITIES__;
    if (bus && typeof bus.register === 'function') {
      bus.register('transfer.pack@1', capApi, { version: APP_VERSION, provider: 'ST-pack-transfer' });
    } else {
      const reg = globalThis.__TAVERN_CAPABILITIES_MAP__ || new Map();
      reg.set('transfer.pack@1', capApi);
      globalThis.__TAVERN_CAPABILITIES_MAP__ = reg;
    }
  } catch { /* ignore */ }

  // 检查是否有在刷新前暂存的待安装扩展清单（完全自动化）
  const pendingManifestRaw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('stpt.pendingManifestInstall') : null;
  if (pendingManifestRaw) {
    try {
      sessionStorage.removeItem('stpt.pendingManifestInstall');
      const pending = JSON.parse(pendingManifestRaw);
      if (Array.isArray(pending?.items) && pending.items.length) {
        setTimeout(() => {
          view.openExtensionManager(pending.items, { autoInstall: !!pending.auto });
        }, 500);
      }
    } catch { /* 忽略 */ }
  }

  // 教程模式首帧优先：先弹蒙层，真实读库与宿主配额推迟到退出教程再补（2026-11-12 用户裁定）。
  if (settings.autoTutorial) {
    try {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => view.openTutorial());
      else view.openTutorial();
    } catch { /* 隐私模式 */ }
  }
  async function refreshStorageQuota() {    // 两条读数彼此独立：任一失败都不能拖垮另一条。
    const [browser, hostQuota] = await Promise.all([
      Promise.resolve().then(() => readBrowserQuota()).catch(() => null),
      (host.platform === 'luker' || host.platform === 'pl')
        ? Promise.resolve().then(() => readHostStorageQuota()).catch(() => null)
        : Promise.resolve(null),
    ]);
    view.setStorage({ browser, host: hostQuota });
  }
  /** 真实数据装载：教程演示期间整体推迟，退出教程后由 onTutorialExit 触发；只装一次。 */
  let realDataLoaded = false;
  async function loadRealData() {
    if (realDataLoaded) return;
    realDataLoaded = true;
    // 设置项：每次加载清空浏览器里的暂存数据包（不含设置/偏好/日志）。
    if (settings.clearPackagesOnLoad) {
      try {
        await clearStoredFiles();
        logger.info(t('log.storageCleared'));
      } catch (err) {
        logger.warn(t('log.workspaceReadFailed', { msg: err?.message || String(err) }));
      }
    }
    await syncPackages();
    // 自愈存量 unknown 记录：历史版本导入未落盘真实 layout，加载后基于包内结构补识别并回写。
    const unknownImports = state.packages.filter((p) => p.zone === 'import' && p.unrecognized);
    if (unknownImports.length > 0) {
      let healed = 0;
      for (const p of unknownImports) {
        try {
          const blob = await blobOf(p);
          if (!blob) continue;
          const det = await detectLayout(blob);
          if (det?.layout && det.layout !== 'unknown') {
            if (await updateFileLayout(p.id, det.layout)) healed += 1;
          }
        } catch { /* 单包损坏不影响其余包自愈 */ }
      }
      if (healed > 0) await syncPackages();
    }
    await refreshStorageQuota();
  }
  if (!settings.autoTutorial) {
    await loadRealData();
    maybeShowChangelog();
  }
  if (typeof document !== 'undefined') {
    // 读数必须随数据变化：操作后由 syncPackages 触发，另有低频兜底刷新。
    quotaTimer = setInterval(() => { if (!document.hidden) refreshStorageQuota(); }, 15000);
    onVisibilityChange = () => { if (!document.hidden) refreshStorageQuota(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  /**
   * 启动备份计划调度器（仅在酒馆页面打开期间生效，UI 必须如实这么写）。
   *
   * 设计要点全部来自审计 §B.3 与 PLAN §1.3：
   * - 触发器只用「可见期心跳」+「宿主事件」+「错失补跑」三种，**永不承诺后台运行**；
   * - `isBusy()` 为真时**跳过**而不是排队（排队会让 N 个计划堆积成雪崩）；
   * - 指数退避重试 3 次，仍失败就落 `lastResult.failed` 并停本轮；
   * - 独立宿主/Web 形态无宿主端点 ⇒ 不启动（计划本身是「拉取宿主备份」）。
   */
  function startBackupPlanRunner() {
    if (!host.isPlugin) return null;
    if (backupPlanRunner) return backupPlanRunner;
    backupPlanRunner = createBackupPlanRunner({
      listPlans: () => refreshBackupPlans(),
      savePlan: (plan) => saveBackupPlan(plan),
      executePlan: async (plan) => {
        const status = await executeBackupPlan(plan);
        return { ok: status === 'done', status, reason: status === 'done' ? '' : `status:${status}` };
      },
      isBusy: () => state.busy || isRestoreInFlight(),
      onState: (snapshot) => {
        state.backupPlanState = snapshot;
        view.setBackupPlanState?.(snapshot);
        // 计划跑完就刷新计划快照与视图（lastRunAt / nextRunAt 必须同源实时）。
        if (snapshot?.type === 'run-end' || snapshot?.type === 'plan-end') {
          void refreshBackupPlans();
        }
      },
    });
    // 错失补跑 + 可见期心跳；隐藏时由 runner 自己停表。
    void backupPlanRunner.start({ catchUp: true });
    if (typeof document !== 'undefined') {
      backupPlanVisibilityHook = () => {
        void backupPlanRunner?.handleVisibilityChange(document.visibilityState);
      };
      document.addEventListener('visibilitychange', backupPlanVisibilityHook);
    }
    return backupPlanRunner;
  }

  /**
   * 启动扩展自动更新调度器（`src/app/auto-update-scheduler.js`）。
   *
   * 这条接线的关键事实（审计缺口 4，P0）：视图层原有的 `scheduleAutoUpdates()`
   * **完全不读** `extAutoToolsOn`，于是「自动更新：关」之后规则仍在后台跑，
   * 而关掉总开关后规则行不再渲染 ⇒ 用户**失去关闭能力**。调度器把总开关判定
   * 放在 `readSwitch()` 首行，且「关即停表 + 清态」，本函数只负责把它接上。
   *
   * `resolveRepo` / `fetchVersion` / `applyUpdate` 复用视图既有的宿主能力
   * （`view.autoUpdateProbe`），不在控制器里重造一套 Git 客户端。
   */
  function startAutoUpdateScheduler() {
    if (autoUpdateScheduler) return autoUpdateScheduler;
    autoUpdateScheduler = createAutoUpdateScheduler({
      loadSettings: () => loadSettings(),
      persistLastAt: (name, lastAt) => {
        // 落盘到规则自身（`settings.gitAutoUpdateRules[name].lastAt`）：
        // 刷新后 `nextAt` 由持久化 lastAt 推出，不再「刷新一次 = 全量查一轮」。
        try {
          const cur = loadSettings();
          const rules = { ...(cur.gitAutoUpdateRules || {}) };
          if (!rules[name]) return false;
          rules[name] = { ...rules[name], lastAt };
          saveSettings({ ...cur, gitAutoUpdateRules: rules });
          Object.assign(settings, loadSettings());
          return true;
        } catch (err) {
          logger.warn(`[auto-update] lastAt 落盘失败: ${err?.message || err}`);
          return false;
        }
      },
      /* 仓库坐标：规则可自带 url，否则从已装扩展登记表反查（与视图同源）。 */
      resolveRepo: (name, rule) => {
        const cur = loadSettings();
        const reg = (cur.gitInstalls || []).find((r) => r?.name === name);
        const url = String(rule?.url || reg?.url || '').trim();
        if (!url) return null;
        const parsed = parseRepoUrl(url);
        if (!parsed?.ok) return null;
        return { parsed, ref: String(reg?.ref || ''), url };
      },
      /* 版本探测：先取最新提交 sha，与本地已知 sha 相同即「无变化」（省掉整份 manifest）。
         这一步是审计缺口 1 的核心：完整 manifest GET 在未认证配额下会瞬间打爆。
         仓库坐标由调度器经 `resolveRepo` 解好再传进来（`repo`），这里不重复解析。 */
      fetchVersion: async ({ repo, knownSha, etag } = {}) => {
        if (!repo?.parsed) return { ok: false, reason: 'not-found' };
        const remote = getGitRemote();
        const commit = await remote.latestCommit(repo.parsed, repo.ref || '');
        if (!commit?.ok) {
          return {
            ok: false,
            reason: String(commit?.reason || 'network'),
            status: Number(commit?.status) || 0,
            headers: commit?.headers || null,
          };
        }
        const sha = String(commit?.commit?.sha || commit?.data?.sha || commit?.sha || '');
        if (knownSha && sha && sha === knownSha) {
          return { ok: true, sha, version: '', unchanged: true };
        }
        const manifest = await remote.remoteManifest(repo.parsed, repo.ref || '', null, { etag });
        if (!manifest?.ok) {
          return {
            ok: false,
            reason: String(manifest?.reason || 'network'),
            status: Number(manifest?.status) || 0,
            headers: manifest?.headers || null,
          };
        }
        if (manifest.notModified) {
          return { ok: true, sha, version: '', etag: String(manifest?.etag || etag || ''), unchanged: true };
        }
        let version = String(manifest?.version || '');
        if (!version && typeof manifest?.text === 'string') {
          try { version = String(JSON.parse(manifest.text).version || ''); } catch { version = ''; }
        }
        return { ok: true, sha, version, etag: String(manifest?.etag || '') };
      },
      applyUpdate: async (ctx) => {
        const name = typeof ctx === 'string' ? ctx : String(ctx?.name || '');
        const cur = loadSettings();
        const reg = (cur.gitInstalls || []).find((r) => r?.name === name);
        if (!reg?.url) return false;
        try {
          const result = await installExtensionBatch(
            [{ url: reg.url, branch: reg.ref || '' }],
            { onEntry: () => {}, onLog: (line) => logger.info(String(line)) },
          );
          return Array.isArray(result) && result.some((r) => r?.status === 'ok');
        } catch (err) {
          logger.warn(`[auto-update] ${name} 更新失败: ${err?.message || err}`);
          return false;
        }
      },
      compareVersions,
    });
    autoUpdateScheduler.start();
    return autoUpdateScheduler;
  }

  view.setProgress(0, t('progress.ready'));
  logger.info(t('log.workbenchReady', { host: host.isPlugin ? t('header.plugin', { host: HOST_LABEL[host.platform] || t('host.fallback') }) : t('header.web') }));
  // main() 全程无异常跑到这里才算初始化成功；此前置位会让失败态无法重试（红队修复）。
  /* 两个调度器都在「数据已装载、视图已就绪」之后启动：
     先启动会在计划还没读到、宿主端点还没探明时盲跑一轮（审计 §B.3 的互斥要求）。 */
  await refreshBackupPlans();
  startBackupPlanRunner();
  if (settings.extAutoToolsOn === true) startAutoUpdateScheduler();
  initialized = true;
}

/* 单页常驻下不会被调用，供 HMR / 测试 / 未来卸载路径使用：清理全部长生命周期资源。
   四个 dispose 必须联动，否则只清定时器、视图 observer、宿主 DOM observer 与设置面板委托监听仍然存活。 */
export function disposeMain() {
  if (quotaTimer) { clearInterval(quotaTimer); quotaTimer = null; }
  if (onVisibilityChange && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange = null;
  }
  /* 调度器必须显式销毁：它们各自持有自续期定时器，只置 null 会让旧定时器
     继续按旧 state 跑（HMR 后表现为「同一计划被执行两次」）。 */
  try { backupPlanRunner?.dispose?.(); } catch { /* 忽略 */ }
  try { autoUpdateScheduler?.stop?.(); } catch { /* 忽略 */ }
  if (backupPlanVisibilityHook && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', backupPlanVisibilityHook);
  }
  backupPlanRunner = null;
  autoUpdateScheduler = null;
  backupPlanVisibilityHook = null;
  try { destroyViewObservers?.(); } catch { /* 忽略 */ }
  try { stopHostDomWatch?.(); } catch { /* 忽略 */ }
  try { inspectMountHandle?.unmount?.(); inspectMountHandle = null; } catch { /* 忽略 */ }
  try { disposeSettingsPanel?.(); } catch { /* 忽略 */ }
  // 红队修复：释放长生命周期订阅，避免 HMR / 卸载后回调仍持有旧 view 引用。
  try { unsubscribeExportQueue?.(); } catch { /* 忽略 */ }
  try { unsubscribeNativeExportWatch?.(); } catch { /* 忽略 */ }
  try { unsubscribeLogger?.(); } catch { /* 忽略 */ }
  try { unsubscribeLocaleChange?.(); } catch { /* 忽略 */ }
  try { uninstallGlobalErrorCapture?.(); } catch { /* 忽略 */ }
  unsubscribeExportQueue = null;
  unsubscribeNativeExportWatch = null;
  unsubscribeLogger = null;
  unsubscribeLocaleChange = null;
  uninstallGlobalErrorCapture = null;
}

/**
 * 浏览器真实配额（字节）。
 * API 不可用返回 null（界面显示「未提供读数」）；quota 为 0 时**仍返回已用量**，
 * 由界面显示「已用 X · 配额不限/未知」——不允许把「读不到总量」渲染成假 0 总量。
 */
async function readBrowserQuota() {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
    const { usage, quota } = await navigator.storage.estimate();
    const used = Number(usage);
    const total = Number(quota);
    if (!Number.isFinite(used) && !Number.isFinite(total)) return null;
    return {
      used: Number.isFinite(used) ? used : 0,
      total: Number.isFinite(total) && total > 0 ? total : 0,
    };
  } catch {
    return null;
  }
}

function bootstrap() {
  mountDebugProbe();
  const host = detectHost();
  /* 全边界捕获必须在任何业务代码之前装好：main() 内的初始化异常也要能进日志面板。
     宿主插件模式下仅捕获归属本插件的错误，严禁把第三方扩展的 Script error. 截胡弹窗。 */
  installGlobalErrorCapture({ isPlugin: Boolean(host?.isPlugin) });
  if (host.isPlugin) {

    mountExtensionRowButton(() => {
      closeHostExtensionSurface();
      openConverterModal();
    });
    // 原生入口逐宿主不同（2026-11-04 实测核对，不可按「都有账户面板」假设）：
    //  · ST        → 账户面板 .userBackupButton
    //  · Luker     → 账户面板 →「Backup & Restore」弹层的 .backupActionRow
    //  · TauriTavern → 扩展列表「Data Migration」#data_migration_export_button（无账户面板入口）
    //  · PureTavern → 扩展「PureTavern 数据管理」dialog 的 #ptdm-export
    if ((host.platform === 'luker' || host.platform === 'pl')) {
      mountLukerBackupManagerButton(() => nativePullHook?.());
    } else if (host.platform === 'tt') {
      mountTtDataMigrationButton(() => nativePullHook?.());
    } else if (host.platform === 'pt') {
      mountPtDataManagementButton(() => nativePullHook?.());
    } else {
      mountNativeBackupButton(() => nativePullHook?.());
    }
    return;
  }
  const app = document.getElementById('app');
  if (!app) return;
  app.classList.add('app-standalone');
  if (app.childElementCount === 0) app.innerHTML = trustedStaticMarkup(getWorkbenchHtml({ isStandalone: true }));
  applyI18n(app);
  if (!initialized) {
    // initialized 只在 main() 成功后由 main 结尾置位；失败重置以便重试（红队修复）。
    main(app).catch((err) => {
      initialized = false;
      logger.error(`[init] main 初始化失败，可重试: ${err?.message || err}`);
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
  else bootstrap();
}
