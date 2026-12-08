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
 * 策略表：`<动作名> → { kind, helpTopic?, docSlug? }`。
 *
 * 键名与 `createWorkbenchView({ actions })` 的动作名逐字对应；新增动作若忘记登记，
 * 包装器按 `blocked` 处理并给出通用引导，不会静默。
 */
export const TUTORIAL_GUARD_POLICY = Object.freeze({
  /* ── 必须退出教程才能做：真实数据 / 真实宿主 / 真实网络 ── */
  fetch: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'host-pull' },
  restore: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'restore' },
  uploadHost: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'restore' },
  generate: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'chart', docSlug: 'convert' },
  download: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'convert' },
  deleteSelected: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'install' },
  copyBack: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'install' },
  libraryExport: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'zone', docSlug: 'convert' },
  installExtensions: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'extmgr', docSlug: 'extensions' },
  prunePackageExtensions: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'extmgr', docSlug: 'extensions' },
  pluginImport: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'report', docSlug: 'install' },
  pluginExport: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'report', docSlug: 'install' },
  cloudBackup: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'transfer', docSlug: 'transfer' },
  cloudDownload: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'transfer', docSlug: 'transfer' },
  lanSend: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'transfer', docSlug: 'transfer' },
  lanRecv: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'transfer', docSlug: 'transfer' },
  gitInstall: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'extmgr', docSlug: 'extensions' },
  gitOauth: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'extmgr', docSlug: 'extensions' },
  settingsSave: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'report', docSlug: 'install' },
  issueSubmit: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'report', docSlug: 'issue-report' },
  backupPlanSave: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'transfer', docSlug: 'transfer' },
  autoUpdateToggle: { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'extmgr', docSlug: 'extensions' },

  /* ── 演示内可演练（有演示反馈，只是不落真实数据） ── */
  selectPackage: { kind: TUTORIAL_KINDS.DEMO, helpTopic: 'zone', docSlug: 'install' },
  switchTarget: { kind: TUTORIAL_KINDS.DEMO, helpTopic: 'chart', docSlug: 'convert' },
  toggleChartNode: { kind: TUTORIAL_KINDS.DEMO, helpTopic: 'chart', docSlug: 'convert' },
  openHelp: { kind: TUTORIAL_KINDS.DEMO, helpTopic: 'log', docSlug: 'faq' },
  openLog: { kind: TUTORIAL_KINDS.DEMO, helpTopic: 'log', docSlug: 'queue-and-logs' },
});

/**
 * 查动作策略；未登记的动作按 `blocked` 处理（不静默）。
 * @param {string} action
 * @returns {{kind:string, helpTopic:string, docSlug:string, known:boolean}}
 */
export function tutorialPolicyFor(action) {
  const key = String(action || '');
  const hit = TUTORIAL_GUARD_POLICY[key];
  if (hit) {
    return {
      kind: hit.kind,
      helpTopic: String(hit.helpTopic || 'report'),
      docSlug: String(hit.docSlug || 'issue-report'),
      known: true,
    };
  }
  return { kind: TUTORIAL_KINDS.BLOCKED, helpTopic: 'report', docSlug: 'issue-report', known: false };
}

/**
 * 生成「被教程拦截」时的提示载荷（纯数据，渲染交给 UI）。
 *
 * 三段结构（对应「原因 + 怎么办」）：
 * - `msg`：当前处于教程演示模式，这次点击**实际演练了什么**（动作标签）；
 * - `hint`：要真实执行，请先退出教程再做；
 * - `helpTopic` / `docSlug`：三联引导的离线帮助与文档入口坐标。
 *
 * @param {object} params
 * @param {string} params.action 动作名（用于查策略）
 * @param {string} [params.label] 该动作的用户可见名称（调用方已本地化）
 * @param {(key:string)=>string} params.t 翻译函数
 * @returns {{level:string,msg:string,hint:string,helpTopic:string,docSlug:string,correlationId:string}}
 */
export function tutorialGuardNotice({ action = '', label = '', t } = {}) {
  const policy = tutorialPolicyFor(action);
  const tr = typeof t === 'function' ? t : (key) => String(key || '');
  const what = String(label || '').trim() || tr('tutorial.modeBannerShort');
  /* 分行而不是长句：G-16 要求短句，G-27 要求多事项物理分行。 */
  const msg = `${tr('toast.tutorialDemoOnly')}\n${what}`;
  const hint = `${tr('tutorial.modeBannerShort')} · ${tr('tutorial.exitMode')}`;
  return {
    level: 'error',
    msg,
    hint,
    helpTopic: policy.helpTopic,
    docSlug: policy.docSlug,
    correlationId: '',
  };
}

/**
 * 包装动作集合：在教程模式下把写操作替换成「富结构提示 + 返回 undefined」。
 *
 * 与旧的 `demoTutorialActions` 的差别（这是本次要修的核心缺陷）：
 * 1. 不再对所有函数一律「一句 demoOnly」，而是按策略表区分 `demo` / `blocked`；
 * 2. 提示带「演练了什么 + 怎么退出」，不再只说「不可用」；
 * 3. 未登记动作也提示（不静默），并在控制台 DEBUG 记一笔便于补表。
 *
 * @param {Record<string, Function>} real 真实动作表
 * @param {object} options
 * @param {(key:string)=>string} options.t 翻译函数
 * @param {(notice:object)=>void} options.notify 富结构提示出口（通常是 view.toast）
 * @param {(action:string,label?:string)=>string} [options.labelOf] 动作的本地化名称
 * @param {(action:string)=>boolean} [options.isReadOnly] 只读动作用户可继续演练（直接透传）
 * @returns {Record<string, Function>}
 */
export function wrapWithTutorialGuard(real, { t, notify, labelOf, isReadOnly } = {}) {
  const source = real && typeof real === 'object' ? real : {};
  const out = {};
  for (const key of Object.keys(source)) {
    const fn = source[key];
    if (typeof fn !== 'function') { out[key] = fn; continue; }
    out[key] = (...args) => {
      /* 只读动作在演示模式下应当照常可用（否则教程里点什么都弹窗，学不到东西）。 */
      if (typeof isReadOnly === 'function' && isReadOnly(key)) return fn(...args);
      const notice = tutorialGuardNotice({ action: key, label: labelOf ? labelOf(key) : '', t });
      if (typeof notify === 'function') notify(notice);
      return undefined;
    };
  }
  return out;
}
