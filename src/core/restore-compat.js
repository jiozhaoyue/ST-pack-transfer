/**
 * 回传兼容判据（纯逻辑，无 DOM，供 UI 与控制器共用）。
 *
 * 本判据只回答一个问题：**该布局的包，其目录结构能否直接落到宿主用户目录**，
 * 即无需先转换就能回传。它不判断宿主是否提供整包恢复端点——那是
 * hostRestoreCapability() 的职责（当前仅 Luker 支持整包恢复，见
 * src/ui/host-bridge.js:344-352）。
 *
 * 代码事实依据：
 * - src/core/transform.js 的 targetEntryPath()：ST / Luker 目标把条目摊平写到 zip 根
 *   （return hubPath，无前缀，见 :1107 / :1112）；TT / PT 目标写 data/default-user/ 前缀
 *   （见 :1109-1111）。
 * - src/core/detect.js 的 LAYOUTS（:3-9）：st=zip 根摊平、l=同 ST 摊平加 manifest、
 *   tt=data/ 根（PT 的 TT 迁移包同形）、pt-native=v1 不支持、unknown。
 * - docs/restore.md:14：不存在增量恢复——结构不匹配时唯一出路是先整体转换，
 *   没有「只回传一部分」的中间态。
 *
 * 因此按目录结构分两族：
 * - flat（摊平，无前缀）：st、l（=luker）
 * - prefixed（data/default-user/ 前缀）：tt、pt
 * 同族可直接回传；跨族或布局未知则必须先转换。
 */

/** 不支持原因的统一 i18n key（ok=false 时恒定，ok=true 时为空串）。 */
export const NEED_CONVERT_REASON = 'restore.incompatible.needConvert';

/** 同族但宿主不同的原因 key（`st↔luker`、`tt↔pt`）：结构可落，但语义未必等价。 */
export const SAME_FAMILY_DIFFERENT_HOST_REASON = 'restore.incompatible.sameFamilyDifferentHost';

/** 残缺 / 伪装增量包的原因 key。 */
export const PARTIAL_DELTA_REASON = 'restore.incompatible.partialDelta';

/** 宿主平台码 → 用户目录结构族。'l' 与 'luker' 等价。 */
// 用 null 原型字典：普通对象字面量的 'constructor' / 'toString' 等原型链键会被
// `foo[key]` 命中（返回函数），导致 canRestoreLayout('constructor', 'constructor') 误判 ok:true。
const HOST_DIR_FAMILY = Object.freeze(Object.assign(Object.create(null), {
  st: 'flat',
  luker: 'flat',
  l: 'flat',
  pl: 'flat',
  tt: 'prefixed',
  pt: 'prefixed',
}));

/** 布局码 → 目录结构族。空串 / unknown 不入表，一律拒绝。'l' / 'pl' 与 'luker' 等价。 */
const LAYOUT_FAMILY = Object.freeze(Object.assign(Object.create(null), {
  st: 'flat',
  l: 'flat',
  luker: 'flat',
  pl: 'flat',
  tt: 'prefixed',
  pt: 'prefixed',
}));

/** 平台 / 布局码归一（`l` / `pl` → `luker`，大小写与空白不敏感）。 */
function normalizeCode(code) {
  const key = String(code ?? '').trim().toLowerCase();
  if (!key) return '';
  return (key === 'l' || key === 'pl') ? 'luker' : key;
}

/**
 * 布局能否直接回传到宿主（按目录结构族判定）。
 *
 * 语义分层（2026-12-06 审计 C-1 / C-2 修正）：
 * - `ok:true` 表示**目录结构可落**，是必要条件而非充分条件；
 * - `sameFamily:true` 表示同族（`st↔luker`、`tt↔pt`）。同族不同宿主时结构能落，
 *   但宿主私有件语义未必等价（TT 的 `_tauritavern/**` 落到 PT 只是沙箱保留），
 *   故额外给出 `hostMatch:false`，供 UI 做二次确认，而不是盲目放行。
 *
 * 明确禁止的两种「伪装放行」：
 * 1. 跨族（flat ↔ prefixed）：目录结构根本对不上，必须先转换；
 * 2. 布局未知 / 空串：无证据即拒绝，不得默认成 ST。
 *
 * @param {'st'|'luker'|'tt'|'pt'|string} hostPlatform 宿主平台码
 * @param {'st'|'l'|'tt'|'pt'|''|'unknown'|string} layout 包布局码
 * @returns {{ok: boolean, reasonKey: string, sameFamily: boolean, hostMatch: boolean}}
 *   `ok=true` 时 `reasonKey` 为空串。
 */
export function canRestoreLayout(hostPlatform, layout) {
  const hostKey = normalizeCode(hostPlatform);
  const layoutKey = normalizeCode(layout);
  const hostFamily = HOST_DIR_FAMILY[hostKey];
  const layoutFamily = LAYOUT_FAMILY[layoutKey];
  if (!hostFamily || !layoutFamily) {
    return { ok: false, reasonKey: NEED_CONVERT_REASON, sameFamily: false, hostMatch: false };
  }
  if (hostFamily !== layoutFamily) {
    return { ok: false, reasonKey: NEED_CONVERT_REASON, sameFamily: false, hostMatch: false };
  }
  return {
    ok: true,
    reasonKey: '',
    sameFamily: true,
    hostMatch: hostKey === layoutKey,
  };
}

/**
 * 同族但不同宿主时是否需要二次确认（供 UI 决定是否弹确认，而非盲目放行）。
 *
 * 为什么需要：审计 C-1 指出旧门禁「同族直接放行」——`st→luker` 与 `tt→pt`
 * 被当成完全等价。结构上确实能落，但宿主私有件、存储引擎、账户窗口能力都不同
 * （见 `host-capabilities.js` 的 `HOST_MATRIX`）。放行可以，但必须让用户知道
 * 「这不是回到原宿主」。
 *
 * @param {string} hostPlatform
 * @param {string} layout
 * @returns {{required: boolean, reasonKey: string}}
 */
export function needsSameFamilyConfirmation(hostPlatform, layout) {
  const verdict = canRestoreLayout(hostPlatform, layout);
  const required = verdict.ok === true && verdict.sameFamily === true && verdict.hostMatch === false;
  return {
    required,
    reasonKey: required ? SAME_FAMILY_DIFFERENT_HOST_REASON : '',
  };
}

/**
 * 增量补丁包能否被当作「完整包」直接恢复。
 *
 * 审计 C-2 指出：`restoreToHost()` / `restoreToLuker()` 自身零校验，注入式调用
 * 可完全绕过门禁；而 `_delta_manifest.json` 只含**变更项**，把它当整包覆盖会让
 * 目标端丢失未包含的旧数据（残缺包伪装成完整包）。
 *
 * 判据保守（无法确证即拒绝，不猜）：
 * - 非增量包（无清单）⇒ `isDelta:false, bulkRestorable:true`（不归本条管）；
 * - 有清单 ⇒ `bulkRestorable:false`，只能先 `incrementalMergeArchives(base, delta)`
 *   合成完整包再恢复；
 * - 清单结构异常（缺 `type:'delta-patch'` 或 `changes` 三元数组不全）⇒ 同样拒绝。
 *
 * @param {object|null} deltaManifest `detectDeltaArchive()` 的返回值
 * @returns {{isDelta: boolean, bulkRestorable: boolean, reasonKey: string}}
 */
export function assessDeltaPackage(deltaManifest) {
  if (!deltaManifest || typeof deltaManifest !== 'object') {
    return { isDelta: false, bulkRestorable: true, reasonKey: '' };
  }
  /* 只有真正带**增量指纹**的清单才算增量包：`type` / `baseArchiveName` / `changes`
     三者任一存在。空对象 `{}` 或任意字符串经 `typeof === 'object'` 兜底后
     不得被误判成增量包——那会把普通包错判成残缺包，属于反向误伤。 */
  const hasDeltaFingerprint = typeof deltaManifest.type === 'string'
    || typeof deltaManifest.baseArchiveName === 'string'
    || Boolean(deltaManifest.changes);
  if (!hasDeltaFingerprint) {
    return { isDelta: false, bulkRestorable: true, reasonKey: '' };
  }
  const changes = deltaManifest.changes;
  const saneChanges = Boolean(changes) && typeof changes === 'object'
    && Array.isArray(changes.added)
    && Array.isArray(changes.modified)
    && Array.isArray(changes.deleted);
  // 有指纹就往「补丁」判：宁可要求用户先合并，也不让残缺包冒充完整包。
  const isWellFormed = deltaManifest.type === 'delta-patch' && saneChanges;
  return {
    isDelta: true,
    bulkRestorable: false,
    reasonKey: isWellFormed ? PARTIAL_DELTA_REASON : PARTIAL_DELTA_REASON,
  };
}

/**
 * 布局码 → 文案用名称。'l' 归一为 'luker'，其余原样返回（幂等）。
 *
 * @param {string} layout 布局码
 * @returns {string} 文案用名称
 */
export function describeLayout(layout) {
  const LABEL_OVERRIDE = Object.freeze(Object.assign(Object.create(null), { l: 'luker' }));
  const key = String(layout);
  return LABEL_OVERRIDE[key] || key;
}
