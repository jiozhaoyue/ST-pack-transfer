/**
 * 教程演示模式守卫策略表（声明式，单一真源）。
 *
 * 背景（用户 2026-12-07 实机截图事故）：教程演示模式下点任何写操作，
 * 此前只会弹一句「演示模式不可用」或有地方干脆**静默 return**——用户既不知道
 * 刚才发生了什么，也不知道怎么真正去做那件事。
 *
 * 本模块只做两件事：
 * 1. 用一张**声明式策略表**集中声明「哪个动作在演示模式下的语义」，
 *    避免 `if (state.tutorialMode)` 散落在各文件里产生盲区；
 * 2. 提供包装器：被拦截的动作统一产出**富结构提示**
 *    （发生了什么 + 这一步在演练什么 + 怎么退出教程做真实操作）。
 *
 * 纪律：
 * - 本模块**零 DOM、零副作用**，只在被调用时返回数据结构；
 * - 文案全部走调用方注入的 `t()`，本模块不持有任何自然语言字面量；
 * - 未知动作默认按「写操作」处理（宁可多提示，不许静默吞掉）。
 *
 * @module src/ui/tutorial-guard
 */

/**
 * 动作语义分类。
 * - `demo`：演示可演练，只是不落真实数据（点击有演示反馈）；
 * - `blocked`：必须退出教程才能做（真实 IO / 真实宿主 / 真实网络）；
 */
export const TUTORIAL_KINDS = Object.freeze({
  DEMO: 'demo',
  BLOCKED: 'blocked',
});

/**
 * 策略表：`<动作名> → { kind, labelKey, helpTopic?, docSlug? }`。
 *
 * 键名与 `createWorkbenchView({ actions })` 的动作名逐字对应；新增动作若忘记登记，
 * 包装器按 `blocked` 处理并给出通用引导，不会静默。
 *
 * `labelKey` 是该动作的**用户可见名称**（双语词典 `tutorial.act.*`）。
 * 这是「禁止回退成『教程演示模式』横幅短名」的落地层：动作名从这张表取，
 * 提示文案里就不再需要拿横幅词占位，一条提示也不会重复两三遍同一个词
 * （2026-12-08 实机截图事故）。
 */
export const TUTORIAL_GUARD_POLICY = Object.freeze({
  /* ── 必须退出教程才能做：真实数据 / 真实宿主 / 真实网络 ── */
  fetch: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.fetch', helpTopic: 'zone', docSlug: 'host-pull' },
  restore: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.restore', helpTopic: 'zone', docSlug: 'restore' },
  uploadHost: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.uploadHost', helpTopic: 'zone', docSlug: 'restore' },
  generate: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.generate', helpTopic: 'chart', docSlug: 'convert' },
  download: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.download', helpTopic: 'zone', docSlug: 'convert' },
  deleteSelected: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.deleteSelected', helpTopic: 'zone', docSlug: 'install' },
  copyBack: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.copyBack', helpTopic: 'zone', docSlug: 'install' },
  libraryExport: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.libraryExport', helpTopic: 'zone', docSlug: 'convert' },
  installExtensions: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.installExtensions', helpTopic: 'extmgr', docSlug: 'extensions' },
  prunePackageExtensions: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.prunePackageExtensions', helpTopic: 'extmgr', docSlug: 'extensions' },
  pluginImport: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.pluginImport', helpTopic: 'report', docSlug: 'install' },
  pluginExport: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.pluginExport', helpTopic: 'report', docSlug: 'install' },
  cloudBackup: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.cloudBackup', helpTopic: 'transfer', docSlug: 'transfer' },
  cloudDownload: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.cloudDownload', helpTopic: 'transfer', docSlug: 'transfer' },
  lanSend: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.lanSend', helpTopic: 'transfer', docSlug: 'transfer' },
  lanRecv: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.lanRecv', helpTopic: 'transfer', docSlug: 'transfer' },
  gitInstall: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.gitInstall', helpTopic: 'extmgr', docSlug: 'extensions' },
  gitOauth: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.gitOauth', helpTopic: 'extmgr', docSlug: 'extensions' },
  settingsSave: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.settingsSave', helpTopic: 'report', docSlug: 'install' },
  issueSubmit: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.issueSubmit', helpTopic: 'report', docSlug: 'issue-report' },
  backupPlanSave: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.backupPlanSave', helpTopic: 'transfer', docSlug: 'transfer' },
  autoUpdateToggle: { kind: TUTORIAL_KINDS.BLOCKED, labelKey: 'tutorial.act.autoUpdateToggle', helpTopic: 'extmgr', docSlug: 'extensions' },

  /* ── 演示内可演练（有演示反馈，只是不落真实数据） ── */
  selectPackage: { kind: TUTORIAL_KINDS.DEMO, labelKey: 'tutorial.act.selectPackage', helpTopic: 'zone', docSlug: 'install' },
  switchTarget: { kind: TUTORIAL_KINDS.DEMO, labelKey: 'tutorial.act.switchTarget', helpTopic: 'chart', docSlug: 'convert' },
  toggleChartNode: { kind: TUTORIAL_KINDS.DEMO, labelKey: 'tutorial.act.toggleChartNode', helpTopic: 'chart', docSlug: 'convert' },
  openHelp: { kind: TUTORIAL_KINDS.DEMO, labelKey: 'tutorial.act.openHelp', helpTopic: 'log', docSlug: 'faq' },
  openLog: { kind: TUTORIAL_KINDS.DEMO, labelKey: 'tutorial.act.openLog', helpTopic: 'log', docSlug: 'queue-and-logs' },
});

/**
 * 教程演示模式下的只读动作白名单：这些入口在演示态照常透传，
 * 否则教程里点什么都弹提示，用户学不到任何操作。
 *
 * 单一真源放在本模块，视图从这里导入，禁止再各写一份（曾散落在视图里）。
 */
export const TUTORIAL_READONLY_ACTIONS = Object.freeze(new Set([
  'activity', 'onProgress', 'queuePause', 'queueResume', 'queueMove', 'queueRemove',
  'pendingRemove', 'pendingClear', 'pendingDownload', 'pendingStash',
  'openExtensionManifest', 'gotoImportZone', 'inspectPackage', 'storageInspector',
  'restoreEligibility', 'settings', 'settingsRead', 'openIssueReporter',
  'onActivePackage', 'onTargetChange',
  'openHelp', 'openLog', 'reportDownload', 'exportAssetList',
]));

/**
 * 其余动作名的标签键（不在策略表里，但同样可能出现在教程提示上）。
 *
 * 与 `TUTORIAL_GUARD_POLICY` 合起来覆盖 `createWorkbenchView({ actions })` 的全部键，
 * 保证任何被拦截的动作都能说出自己的名字。
 */
export const TUTORIAL_EXTRA_LABELS = Object.freeze({
  activity: 'tutorial.act.activity',
  onProgress: 'tutorial.act.onProgress',
  restoreEligibility: 'tutorial.act.restoreEligibility',
  gotoImportZone: 'tutorial.act.gotoImportZone',
  taskPause: 'tutorial.act.taskPause',
  taskResume: 'tutorial.act.taskResume',
  taskAbort: 'tutorial.act.taskAbort',
  queuePause: 'tutorial.act.queuePause',
  queueResume: 'tutorial.act.queueResume',
  queueAbort: 'tutorial.act.queueAbort',
  queueMove: 'tutorial.act.queueMove',
  queueRemove: 'tutorial.act.queueRemove',
  pendingDownload: 'tutorial.act.pendingDownload',
  pendingStash: 'tutorial.act.pendingStash',
  pendingRemove: 'tutorial.act.pendingRemove',
  pendingClear: 'tutorial.act.pendingClear',
  reportDownload: 'tutorial.act.reportDownload',
  exportAssetList: 'tutorial.act.exportAssetList',
  openExtensionManifest: 'tutorial.act.openExtensionManifest',
  listHostExtensions: 'tutorial.act.listHostExtensions',
  hostIdentity: 'tutorial.act.hostIdentity',
  listServerPlugins: 'tutorial.act.listServerPlugins',
  serverPluginUpdate: 'tutorial.act.serverPluginUpdate',
  serverPluginDelete: 'tutorial.act.serverPluginDelete',
  serverPluginInstallDeps: 'tutorial.act.serverPluginInstallDeps',
  serverPluginInstall: 'tutorial.act.serverPluginInstall',
  hostExtensionGit: 'tutorial.act.hostExtensionGit',
  packageGit: 'tutorial.act.packageGit',
  deleteExtension: 'tutorial.act.deleteExtension',
  updateExtension: 'tutorial.act.updateExtension',
  moveExtension: 'tutorial.act.moveExtension',
  backupSelectedToCloud: 'tutorial.act.backupSelectedToCloud',
  autoBackup: 'tutorial.act.autoBackup',
  listBackupPlans: 'tutorial.act.listBackupPlans',
  saveBackupPlan: 'tutorial.act.saveBackupPlan',
  getActiveDropPrefixes: 'tutorial.act.getActiveDropPrefixes',
  getProtectedPrefixes: 'tutorial.act.getProtectedPrefixes',
  runBackupPlan: 'tutorial.act.runBackupPlan',
  getBackupPlanState: 'tutorial.act.getBackupPlanState',
  restartAutoUpdateScheduler: 'tutorial.act.restartAutoUpdateScheduler',
  importCloudPack: 'tutorial.act.importCloudPack',
  lan: 'tutorial.act.lan',
  settings: 'tutorial.act.settings',
  openIssueReporter: 'tutorial.act.openIssueReporter',
  storageInspector: 'tutorial.act.storageInspector',
  uploadRequest: 'tutorial.act.uploadRequest',
  inspectPackage: 'tutorial.act.inspectPackage',
  uploadPrivate: 'tutorial.act.uploadPrivate',
  privateFiles: 'tutorial.act.privateFiles',
  onActivePackage: 'tutorial.act.onActivePackage',
  onTargetChange: 'tutorial.act.onTargetChange',
  onTutorialExit: 'tutorial.act.onTutorialExit',
  close: 'tutorial.act.close',
  settingsRead: 'tutorial.act.settingsRead',
});

/**
 * 查动作策略；未登记的动作按 `blocked` 处理（不静默）。
 * @param {string} action
 * @returns {{kind:string, labelKey:string, helpTopic:string, docSlug:string, known:boolean}}
 */
export function tutorialPolicyFor(action) {
  const key = String(action || '');
  const hit = TUTORIAL_GUARD_POLICY[key];
  if (hit) {
    return {
      kind: hit.kind,
      labelKey: String(hit.labelKey || labelKeyFor(key)),
      helpTopic: String(hit.helpTopic || 'report'),
      docSlug: String(hit.docSlug || 'issue-report'),
      known: true,
    };
  }
  return {
    kind: TUTORIAL_KINDS.BLOCKED,
    labelKey: labelKeyFor(key),
    helpTopic: 'report',
    docSlug: 'issue-report',
    known: false,
  };
}

/**
 * 取某个动作的标签键：策略表 → 补充表 → `tutorial.act.<action>` 约定。
 * @param {string} action
 * @returns {string}
 */
export function labelKeyFor(action) {
  const key = String(action || '').trim();
  if (!key) return 'tutorial.act.unknown';
  const hit = TUTORIAL_GUARD_POLICY[key];
  if (hit && hit.labelKey) return String(hit.labelKey);
  const extra = TUTORIAL_EXTRA_LABELS[key];
  if (extra) return extra;
  return 'tutorial.act.' + key;
}

/**
 * 词典里没有该动作标签时的可读名：把 camelCase 拆成词并首字母大写。
 *
 * 这是**最后一道兜底**，产出的是动作自己的名字（`lanSend` → `Lan Send`），
 * 不是「教程演示模式」这类横幅词——这样词典漏键时提示也不会重复同一个词。
 *
 * @param {string} action
 * @returns {string}
 */
export function tutorialActionFallbackName(action) {
  const raw = String(action || '').trim();
  if (!raw) return '';
  return raw
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * 解析动作的用户可见名称（调用方注入 `t` 与 `hasKey`，本模块不碰词典）。
 * @param {string} action
 * @param {{t?:(key:string)=>string, hasKey?:(key:string)=>boolean}} hooks
 * @returns {string}
 */
export function tutorialActionName(action, { t, hasKey } = {}) {
  const key = labelKeyFor(action);
  if (typeof t === 'function') {
    if (typeof hasKey === 'function') {
      if (hasKey(key)) return String(t(key) || '');
    } else {
      const value = String(t(key) || '');
      if (value && value !== key) return value;
    }
  }
  return tutorialActionFallbackName(action);
}

/**
 * 生成「被教程拦截」时的提示载荷（纯数据，渲染交给 UI）。
 *
 * 分段结构（对应「这是什么 + 怎么办」），两类语义**文案不同**：
 * - `demo`：这一下已在演示内生效，可以继续点着学，不写真实数据；
 * - `blocked`：这一步要连真实环境，必须先退出教程再做。
 *
 * 关键纪律（2026-12-08 实机截图事故）：
 * 1. `level` **不用 `error`** —— 教程提示不是程序崩溃，红框双描边会误导用户；
 * 2. `suggestLog: false` —— 不挂「查看日志」故障按钮，这里没有故障可查；
 * 3. 文案里不出现「教程演示模式」横幅词 —— 动作名走 `{action}` 插值，
 *    一条提示不会重复两三遍同一个词。
 *
 * @param {object} params
 * @param {string} params.action 动作名（用于查策略）
 * @param {string} [params.label] 该动作的用户可见名称（调用方已本地化）
 * @param {(key:string)=>string} params.t 翻译函数
 * @param {(key:string)=>boolean} [params.hasKey] 词典存在性判定（可选）
 * @param {Record<string,string>} [params.params] 额外插值参数
 * @returns {{level:string,msg:string,hint:string,helpTopic:string,docSlug:string,
 *   correlationId:string,suggestLog:boolean,kind:string,actionName:string}}
 */
export function tutorialGuardNotice({ action = '', label = '', t, hasKey, params } = {}) {
  const policy = tutorialPolicyFor(action);
  const tr = typeof t === 'function' ? t : (key) => String(key || '');
  const explicit = String(label || '').trim();
  const actionName = explicit || tutorialActionName(action, { t, hasKey });
  const demo = policy.kind === TUTORIAL_KINDS.DEMO;
  const vars = { action: actionName, ...(params && typeof params === 'object' ? params : {}) };
  const fill = (key) => String(tr(key) || '').replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
  ));
  return {
    level: 'notice',
    msg: fill(demo ? 'tutorial.guard.demoMsg' : 'tutorial.guard.blockedMsg'),
    hint: fill(demo ? 'tutorial.guard.demoHint' : 'tutorial.guard.blockedHint'),
    helpTopic: policy.helpTopic,
    docSlug: policy.docSlug,
    correlationId: '',
    suggestLog: false,
    kind: policy.kind,
    actionName,
  };
}

/**
 * 包装动作集合：在教程模式下把写操作替换成「富结构提示 + 返回 undefined」。
 *
 * 与旧的 `demoTutorialActions` 的差别（这是本次要修的核心缺陷）：
 * 1. 不再对所有函数一律「一句 demoOnly」，而是按策略表区分 `demo` / `blocked`；
 * 2. 提示带「动作名 + 怎么退出」，不再只说「不可用」，也不再拿横幅短名占位；
 * 3. 未登记动作也提示（不静默），并在控制台 DEBUG 记一笔便于补表。
 *
 * @param {Record<string, Function>} real 真实动作表
 * @param {object} options
 * @param {(key:string)=>string} options.t 翻译函数
 * @param {(notice:object)=>void} options.notify 富结构提示出口（通常是 view.toast）
 * @param {(key:string)=>boolean} [options.hasKey] 词典存在性判定
 * @param {(action:string,label?:string)=>string} [options.labelOf] 动作的本地化名称
 * @param {(action:string)=>boolean} [options.isReadOnly] 只读动作用户可继续演练（直接透传）
 * @param {(action:string,error:unknown)=>void} [options.onUnknown] 未登记动作的补表钩子
 * @returns {Record<string, Function>}
 */
export function wrapWithTutorialGuard(real, {
  t,
  notify,
  hasKey,
  labelOf,
  isReadOnly,
  onUnknown,
} = {}) {
  const source = real && typeof real === 'object' ? real : {};
  const out = {};
  for (const key of Object.keys(source)) {
    const fn = source[key];
    if (typeof fn !== 'function') { out[key] = fn; continue; }
    out[key] = (...args) => {
      /* 只读动作在演示模式下应当照常可用（否则教程里点什么都弹窗，学不到东西）。 */
      if (typeof isReadOnly === 'function' && isReadOnly(key)) return fn(...args);
      const notice = tutorialGuardNotice({
        action: key,
        label: labelOf ? labelOf(key) : '',
        t,
        hasKey,
      });
      if (!tutorialPolicyFor(key).known && typeof onUnknown === 'function') {
        try { onUnknown(key, null); } catch { /* 补表钩子自身异常不得影响提示 */ }
      }
      if (typeof notify === 'function') notify(notice);
      return undefined;
    };
  }
  return out;
}
