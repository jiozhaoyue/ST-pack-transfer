/**
 * 宿主环境桥接与增量流控模块 (SillyTavern & Luker)
 * 负责环境嗅探、CSRF Token 获取、细粒度备份拉取、恢复写入（合并/覆盖）与多包合并。
 */

import { logger } from '../core/logger.js';
import { zipIo, readZipEntryManifest } from '../core/zip-io.js';
import { buildTargetManifest } from '../core/target-inventory.js';
import * as zip from '../vendor/zip.js';
import { isSafeHttpUrl, trustedStaticMarkup } from './escape.js';
import {
  AVAILABILITY,
  isInstallableUrl,
  normalizeManifestEntries,
  shouldAutoOpenInstaller,
} from '../core/extension-manifest.js';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DOWNLOAD_STALL_TIMEOUT_MS,
  SHORT_FETCH_TIMEOUT_MS,
  TimeoutError,
  UPLOAD_TIMEOUT_MS,
  fetchWithTimeout,
  readJsonBounded,
  readStreamChunkBounded,
} from './fetch-bounds.js';
import { STAGE_LABELS } from '../core/stage-timings.js';
import { buildEndpointSelection } from '../core/selection-defaults.js';
import {
  manifestToExtension,
  manifestUrlOf,
  normalizeDiscoverResponse,
  summarizeExtensions,
} from '../core/asset-list.js';
import { capabilityState, getHostCapabilities } from '../core/host-capabilities.js';
import { canRestoreLayout, SAME_FAMILY_DIFFERENT_HOST_REASON } from '../core/restore-compat.js';
import { buildStRestorePlan, ST_RESTORE_CATEGORIES } from '../core/st-restore-plan.js';
import { executeStItemRestore, ST_ITEM_RESTORE_SUPPORT } from './st-item-restore.js';
import { buildAuthedUrl, scrubUrlCredentials } from '../core/git-url.js';
import { t } from '../i18n/index.js';
import {
  RESTORE_UPLOAD_BASE,
  RESTORE_UPLOAD_CHUNK_SIZE,
  RESTORE_UPLOAD_MAX_RETRIES,
  buildRestoreBody,
  buildUploadSessionBody,
  halveChunkLength,
  isChunkEndpointMissing,
  retryDelayMs,
  shouldRetryStatus,
} from '../core/chunked-restore.js';

/**
 * 恢复在途标志（并发互斥）。
 *
 * 两个 `restoreToHost` 并发写同一用户目录时宿主侧行为未定义，故在途时直接拒绝第二次调用。
 * UI 层经 `isRestoreInFlight()` 查询以禁用全部「写回宿主」入口。
 */
let restoreInFlight = false;

/**
 * 在途恢复的内部取消控制器。
 *
 * 存在原因（审计 R-01）：大包上传可能持续数分钟，此前用户**唯一能做的只有刷新页面**。
 * 内部持有控制器而非要求调用方自建，是为了让「取消」在无 DOM 的 Node 环境下也可被测试，
 * 同时收敛成单一取消入口（`cancelRestoreInFlight`）。
 */
let restoreAbort = null;

/** @returns {boolean} 是否有恢复事务正在进行 */
export function isRestoreInFlight() {
  return restoreInFlight;
}

/**
 * 取消在途的恢复写入（R1「UI 提供取消入口」）。
 *
 * 取消是**请求级**的：已上传的数据宿主可能已部分落盘，故调用方必须提示用户
 * 「宿主可能仍在处理，请稍后核对数据」。无在途恢复时为无操作。
 * @returns {boolean} 是否确实取消了一个在途恢复
 */
export function cancelRestoreInFlight() {
  if (!restoreAbort) return false;
  restoreAbort.abort();
  return true;
}

/**
 * 恢复端点候选表（**只作首选顺序**，不是「平台 ↔ 端点」的静态断言）。
 *
 * 事实依据（2026-09-25 认证态黑盒实测，见任务
 * `.trellis/tasks/09-25-batch-restore-luker-endpoint/research/host-endpoint-facts.md`）：
 *   - Luker 2.7.0：`/api/users/restore` → 404；`/api/users/restore-backup` 存在（空体 → 400）。
 *   - ST 1.19.0：两者**均为 404** —— ST 不提供整包恢复能力。
 * 命中结果记入会话缓存，宿主版本演进时靠 404 回退自愈，故本表无需随版本维护。
 */
const RESTORE_ENDPOINT_CANDIDATES = Object.freeze({
  luker: Object.freeze(['/api/users/restore-backup', '/api/users/restore']),
  st: Object.freeze(['/api/users/restore', '/api/users/restore-backup']),
});

/** 会话内命中的恢复端点（不持久化；刷新页面即重新探测） */
let restoreEndpointHit = null;

/**
 * 会话内恢复能力标记：`'unknown'` | `'available'` | `'unsupported'`。
 *
 * `'unsupported'` = 全部候选返回 404/405 ⇒ **本宿主没有整包恢复能力**（ST 实测如此）。
 * 此时必须禁用恢复入口并给出「改用宿主原生方式导入」的说明：既不得把 404 报成「恢复失败」，
 * 也不得留下点了必然失败的按钮（本仓「不出现死按钮」原则）。
 */
let restoreCapability = 'unknown';

/** 判定为不支持时记录「已探测端点 → 状态码」，供 UI 展示原因 */
let restoreUnsupportedDetail = '';

/** @returns {'unknown'|'available'|'unsupported'} 本会话内探测到的恢复能力 */
export function getRestoreCapability() {
  return restoreCapability;
}

/** @returns {boolean} 本宿主是否已被判定为「无整包恢复能力」 */
export function isRestoreUnsupported() {
  return restoreCapability === 'unsupported';
}

/** @returns {string} 不支持时的人类可读原因（含已探测端点），否则空串 */
export function getRestoreUnsupportedReason() {
  return restoreUnsupportedDetail;
}

/**
 * 只读调试探针：供自动化（E2E）断言恢复能力**三态**。
 *
 * 存在的理由：`restoreCapability` 是模块级 `let`，此前**没有任何出口**给页面侧读取
 * ⇒ Playwright 只能验非破坏性的可见性契约，**断言不了真正的三态**（R-19）。
 *
 * 三条硬约束（`design.md` D3.2，违约即缺陷）：
 * 1. **只读**：返回 `Object.freeze` 的快照，**不得**暴露 setter
 *    （否则 E2E 能伪造状态，断言当场失去判别力）；
 * 2. **不成为攻击面**：只暴露**能力枚举 + 原因文案**，
 *    **不得**含 CSRF token / user handle / 文件系统路径
 *    —— 那些有各自的受控获取路径（`getCsrfToken()` / `getHandle()`），不从这里漏出；
 * 3. **挂载由调用方负责**：本函数只在 `host-bridge`（平台差异唯一落点，`L0-9`）产出数据，
 *    是否挂到 `window` 由 `index.js` 决定（含占用检查）。
 *
 * 挂载后须在 `.trellis/spec/frontend/hook-guidelines.md` 的「无全局命名空间」一节**登记**
 * （该节 `:121` 的明文要求）。
 *
 * @returns {Readonly<{capability: 'unknown'|'available'|'unsupported', unsupportedReason: string}>}
 */
export function getRestoreProbe() {
  return Object.freeze({
    capability: restoreCapability,
    unsupportedReason: restoreUnsupportedDetail || '',
  });
}

/** 构造「本宿主无恢复能力」错误（统一文案，避免各处措辞漂移） */
function restoreUnsupportedError() {
  const err = new Error(
    `本宿主未提供整包恢复接口（已探测：${restoreUnsupportedDetail}）。`
    + '请改用宿主原生的导入方式恢复数据包。',
  );
  err.code = 'RESTORE_UNSUPPORTED';
  return err;
}

/**
 * 按平台候选序提交恢复请求，**仅在 404/405 时**回退下一候选。
 *
 * 安全约束（硬）：非 404/405 的失败（超时 / 5xx / 413 / 网络中断 / 取消）一律原样交回，
 * **绝不**改试另一端点——那些情况下请求可能已被宿主处理，换端点重试等于对同一用户目录重复写入。
 *
 * `formData` 内的 body 是 Blob（非流），可安全重复提交。
 *
 * @param {FormData} formData 含 `avatar` / `handle` / `mode` / `incremental` 的表单体
 * @param {{platform: string, token: string, signal?: AbortSignal, timeoutMs?: number}} opts
 * @returns {Promise<Response>} 首个「非 404/405」响应（无论其成败，交由调用方按既有三态处理）
 * @throws {Error} 全部候选均 404/405 时抛 `code='RESTORE_UNSUPPORTED'`
 */
async function postRestoreWithFallback(formData, { platform, token, signal, timeoutMs }) {
  const candidates = RESTORE_ENDPOINT_CANDIDATES[platform] || RESTORE_ENDPOINT_CANDIDATES.st;
  // 命中缓存优先（会话内后续恢复直接打已验证端点，省一次 404 往返）
  const ordered = restoreEndpointHit && candidates.includes(restoreEndpointHit)
    ? [restoreEndpointHit, ...candidates.filter((ep) => ep !== restoreEndpointHit)]
    : candidates;
  const attempted = [];
  for (const endpoint of ordered) {
    const response = await fetchWithTimeout(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'X-CSRF-Token': token,
      },
      body: formData,
    }, { timeoutMs, signal, label: '恢复数据包至宿主' });

    if (response.status !== 404 && response.status !== 405) {
      restoreEndpointHit = endpoint;
      restoreCapability = 'available';
      return response;
    }
    // 404/405 = 该路径无此路由（或方法不符）→ 请求未达处理器，无副作用，可安全试下一候选
    logger.warn(`恢复端点不可用，尝试下一候选：${endpoint} → HTTP ${response.status}`);
    attempted.push(`${endpoint} → ${response.status}`);
  }
  restoreCapability = 'unsupported';
  restoreUnsupportedDetail = attempted.join('、');
  const err = restoreUnsupportedError();
  logger.error(err.message);
  throw err;
}

/**
 * 安全渲染状态文本：图标拆为独立节点，文本走 textContent。
 *
 * 存在原因：安装失败时的错误消息可能来自宿主响应正文（用户/服务端可控），
 * 若走 innerHTML 模板插值即构成注入面。
 * @param {HTMLElement|null} el 目标元素
 * @param {string} iconClass Font Awesome 类名（空则不加图标）
 * @param {string} text 展示文本（按纯文本处理）
 * @param {string} [color] 文本颜色
 * @param {string} [iconColor] 图标颜色（缺省继承文本色）
 */
function setStatusContent(el, iconClass, text, color, iconColor) {
  if (!el) return;
  el.textContent = '';
  if (iconClass) {
    const icon = document.createElement('i');
    icon.className = iconClass;
    if (iconColor) icon.style.color = iconColor;
    el.appendChild(icon);
    el.appendChild(document.createTextNode(' '));
  }
  el.appendChild(document.createTextNode(text));
  if (color) el.style.color = color;
}

/**
 * 宿主平台代码 → 转换器布局代码映射。
 * convert() 只接受 st|l|tt|pt (src/core/transform.js TARGETS)，
 * 而 detectHost() 返回 st|luker|standalone —— 'luker' 必须映射为 'l'，
 * 否则宿主导出直出路径把 'luker' 传给 convert() 会抛
 * "convert: target 必须是 st|l|tt|pt 之一"。
 * @param {'st'|'luker'|'standalone'|string} platform detectHost() 平台代码
 * @returns {string} 转换器布局代码 (st|l) 或原样透传
 */
export function hostLayoutCode(platform) {
  if (platform === 'luker') return 'l';
  return platform;
}

/** 转换器接受的四个布局码（`convert()` 的 TARGETS 子集）。 */
const TARGET_LAYOUT_CODES = new Set(['st', 'l', 'tt', 'pt']);

/**
 * 目标选择器的**原始值** → 转换器布局代码（`st|l|tt|pt`）。
 *
 * 2026-10-27 R1.2 起选择器只有四项英文全称（值仍是布局码），
 * 旧版 `native` 选项已删除——「宿主原生格式」的等价物就是当前宿主那一项本身。
 *
 * @param {string} [rawValue] 选择器原始值
 * @param {'st'|'luker'|'standalone'|string} [platform] 当前宿主平台码（保留签名，仅用于空值兜底）
 * @param {string} [fallback='l'] 选择器缺失/为空时的缺省布局码
 * @returns {string} 布局码 `st|l|tt|pt`
 */
export function resolveTargetLayout(rawValue, platform, fallback = 'l') {
  const known = TARGET_LAYOUT_CODES;
  const v = String(rawValue ?? '').trim();
  if (known.has(v)) return v;
  // 未知值（含已删除的旧版 `native`、脏存档）一律回落到当前宿主布局：
  // 「宿主原生格式」的语义本来就等于宿主那一项，不能把字符串直接交给转换器。
  const hostLayout = hostLayoutCode(platform || '');
  if (known.has(hostLayout)) return hostLayout;
  return known.has(fallback) ? fallback : 'st';
}

/**
 * 宿主导出端点的**缺省选择体**：只含 10 个标准类目、全 `true`。
 *
 * 由唯一默认源派生（`src/core/selection-defaults.js`）——形状与既往逐字节相同，
 * 只是不再手写第二份字面量（用户 2026-10-14 裁定 OQ-1「13 键为准」后的统一）。
 * 特殊类目（backups/cache/appPrivate）**不在**这里：它们走插件侧的 `include*` 参数，不走端点布尔。
 */
export const FULL_SELECTION = buildEndpointSelection();

/**
 * 宿主平台代码 → `/api/users/backup` 是否支持 **selection 透传**。
 *
 * **显式声明，不做布尔推导**（R4.1）。此前该判断是 `index.js` 里的一行
 * `host.platform === 'luker'`——新增宿主时会**静默**走入错误分支，
 * 且看不出「其它宿主到底是不支持还是没验过」。
 *
 * 语义差异：
 * - `st`：端点不支持 selection → 必须请求全量包，类目筛选在**插件内过滤**生效。
 * - `luker`：端点原生支持 selection → **直接透传**勾选。
 * - `tt` / `pt`：**未取证**，按保守处理（不支持 → 全量 + 插件内过滤）——
 *   结果正确，只是多传一些字节。
 *
 * 未列出的宿主同样按「不支持」处理；调用方可通过 `known: false` 区分
 * 「确认不支持」与「未取证」。
 */
const BACKUP_SELECTION_SUPPORT = Object.freeze({
  st: false,
  luker: true,
  tt: false,
  pt: false,
});

/**
 * 求值宿主 `/api/users/backup` 的 selection 能力——**唯一求值点**（R4.1）。
 *
 * @param {'st'|'luker'|'standalone'|string} platform detectHost() 平台代码
 * @returns {{ supported: boolean, known: boolean, reason: string }}
 *   `supported` 是否可透传 selection；
 *   `known` 该宿主是否已取证（false = 走保守路径）；
 *   `reason` **状态读数**（非解释性文案，可直接展示）
 */
export function hostSelectionCapability(platform) {
  const declared = BACKUP_SELECTION_SUPPORT[platform];
  return {
    supported: declared === true,
    known: declared !== undefined,        // 区分「确认不支持」与「未取证」
    reason: declared === true ? '宿主透传勾选' : '全量导出后插件内过滤',   // 状态读数
  };
}

/**
 * 宿主平台代码 → **整包恢复写回**是否可用（死按钮防护 F5 的唯一求值点）。
 *
 * 事实依据（2026-11-21 端点实测 + 2026-12-06 审计复核，见
 * `test-results/screenshots/restore-endpoints/` 下 st-facts.json / luker-facts.json /
 * tt-pt-facts.json 与 `test-results/screenshots/restore-luker-live/luker-restore-verdict.json`）：
 * - `luker`：可用——`/api/users/restore-backup` 实测存在，merge / overwrite 均 HTTP 200。
 * - `st`：**整包**不可用——两候选端点 GET 均 404（ST 路由 POST-only，状态码不构成存在性确证）；
 *   Authority `st-restore` 增强端点实测不存在（`authorityAvailable=false`）。
 *   注意：ST 有**分项**写入端点，那由 `hostRestoreMatrix()` / `restoreStItemsToHost()` 表达，
 *   本函数只回答「能否一次 POST 交付整包」这一件事。
 * - `tt`：不可用——Tauri 桌面工程无浏览器/HTTP 恢复端点，恢复走原生文件迁移人工导入。
 * - `pt`：不可用——纯前端 legacy 路由，恢复走数据管理面板人工导入，无服务端写入端点。
 *
 * 这里返回的是**静态能力**（不发起任何请求、不做端点探测）；真实探测失败的具体原因
 * 由 `getRestoreUnsupportedReason()` 提供，视图层优先展示后者，未探测时退回本表的 i18n key。
 *
 * 返回值形状**刻意保持二元不变**：`src/ui/workbench-view.js` 与既有单测都消费
 * `{ supported, reasonKey }`。三态分级（D-22 要求的 `bulkRestore`/`itemRestore`/
 * `granularity`）由下面的 `hostRestoreMatrix()` 单独提供，避免一次改动同时变更形状与语义。
 *
 * @param {'st'|'luker'|'tt'|'pt'|string} platform detectHost() 平台代码
 * @returns {{ supported: boolean, reasonKey: string }}
 *   `supported` 是否支持整包恢复；`reasonKey` 不支持原因的 i18n key（支持时为空串）
 */
export function hostRestoreCapability(platform) {
  const cap = hostRestoreMatrix(platform);
  return { supported: cap.bulkRestore, reasonKey: cap.reasonKey };
}

/**
 * 宿主恢复能力**三态分级**（D-22；`HOST_MATRIX` 是唯一能力真源）。
 *
 * 为什么要和 `hostRestoreCapability()` 并存：二元 `supported` 把 ST 一律判成
 * 「不可恢复」，这对整包成立、对分项是错的——ST 1.19.1 有覆盖 10 类数据的当前用户
 * 命名空间内写入端点，普通用户即可调用。二元口径曾直接导致 README / i18n / Docs
 * 三处互相打架（审计 §A2 的四条矛盾）。
 *
 * 能力取值全部来自 `HOST_MATRIX`（`src/core/host-capabilities.js`），本函数只做
 * 「平台码归一 + 文案 key 映射」，不再自己维护一张能力表（G-25 单一真源）。
 *
 * @param {'st'|'luker'|'l'|'tt'|'pt'|string} platform
 * @returns {{platform:string, known:boolean, supported:boolean, bulkRestore:boolean,
 *   itemRestore:boolean, granularity:string, excluded:readonly string[], reasonKey:string}}
 *   `supported` 保留二元语义（= `bulkRestore`），新代码请直接读 `bulkRestore`/`itemRestore`。
 */
export function hostRestoreMatrix(platform) {
  const cap = getHostCapabilities(platform);
  const bulkRestore = cap.bulkRestore === true;
  return {
    platform: cap.platform,
    known: cap.known === true,
    supported: bulkRestore,
    bulkRestore,
    itemRestore: cap.itemRestore === true,
    granularity: cap.granularity,
    excluded: cap.excluded,
    reasonKey: bulkRestore ? '' : restoreReasonKeyOf(cap.platform),
  };
}

/**
 * 不支持整包恢复时的原因 i18n key。
 *
 * **只复用既有 key**：本模块无权新增 i18n 条目，返回一个未定义的 key 会让 UI 直出
 * 原始 key 字符串（比没有原因更糟）。ST 的既有文案 `restore.unsupported.st` 本身
 * 已经把限定词写在句子里（"未提供**整包**恢复接口"），与分项能力并不矛盾。
 */
function restoreReasonKeyOf(platform) {
  if (platform === 'tt') return 'restore.unsupported.ttDelta';
  if (platform === 'pt') return 'restore.unsupported.ptDelta';
  return 'restore.unsupported.st';
}

/**
 * 拉取前预览文案（R-A5 纯函数）：发起宿主拉取前给用户看的**状态读数行**。
 * 数据源零新增请求——类目数来自选择表，能力读数来自 `hostSelectionCapability` 声明表。
 * 不支持透传的宿主按端点实际行为展示全量数（FULL_SELECTION 的真值类目数），不展示用户勾选数。
 * @param {'st'|'luker'|string} platform 宿主平台码
 * @param {Record<string, boolean>} [selection] 当前类目勾选（13 键表；透传宿主才采用）
 * @returns {string} 如「将拉取 8 类目 · 宿主透传勾选」
 */
export function describeHostFetchPlan(platform, selection = null) {
  const cap = hostSelectionCapability(platform);
  const base = cap.supported && selection ? selection : FULL_SELECTION;
  const count = Object.values(base).filter(Boolean).length;
  return `将拉取 ${count} 类目 · ${cap.reason}`;
}

/**
 * 宿主注册表（R-A4，数据驱动判定——新增宿主＝加一行，不改判定逻辑）。
 *
 * 判据全部为 2026-10-14 实测（四宿主取证，见 workbench-single-view.md §6）：
 *  - `globalFlag`：前端全局标识（数组顺序即判定优先级；Luker 同时暴露 SillyTavern 全局，故必须最先判）
 *  - `agentIncl` / `agentPrefix`：`/version` 响应 `agent` 串的二级复核特征
 *  - `domProbe`：仅 st 用的 DOM 兜底（老版 ST 可能无全局只有挂载点）
 */
const HOST_REGISTRY = Object.freeze([
  Object.freeze({ code: 'luker', globalFlag: 'lukerContext', agentPrefix: 'Luker', versionKeys: ['stCompatVersion'] }),
  Object.freeze({ code: 'tt', globalFlag: '__TAURITAVERN__', agentIncl: 'TauriTavern' }),
  Object.freeze({ code: 'pt', globalFlag: '__PURE_TAVERN__', agentIncl: 'PureTavern' }),
  Object.freeze({ code: 'st', globalFlag: 'SillyTavern', agentPrefix: 'SillyTavern', domProbe: '#extensionsMenu' }),
]);

/** 注册表单条是否命中（globalFlag 为惰性 getter 时读取可能抛错，按未命中继续） */
function registryHit(entry) {
  try {
    if (typeof globalThis[entry.globalFlag] !== 'undefined') return true;
  } catch {
    // lukerContext 惰性 getter 在宿主脚本未就绪时可能抛错，走后续判据
  }
  if (entry.domProbe && typeof document !== 'undefined' && document.querySelector(entry.domProbe)) {
    return true;
  }
  return false;
}

/**
 * 检测当前运行环境（第 1 级：前端全局，同步）
 *
 * 返回 platform ∈ st|luker|tt|pt|standalone：
 *  - 命中注册表 → 对应宿主码（isPlugin: true）
 *  - 无任何宿主信号 → `standalone`（独立 Web / Node）
 *
 * `unknown` **不在本层产生**——本层的信号集是穷举的（四宿主判据全量登记），
 * 硬造一个不可达分支就是死代码。未登记宿主的兜底在两处：
 *  - 第 2 级 `verifyHostPlatform()`：`/version` 响应形如宿主但映射不上任何注册项 → `unknown`；
 *  - 展示层 `currentHostLabel()`：探测抛错 → `unknown`。
 *
 * 第 2 级复核（`/version` 的 `agent` 串）两级不一致以服务端为准。
 *
 * @returns {{ platform: 'st'|'luker'|'tt'|'pt'|'standalone', isPlugin: boolean, confidence: 'frontend'|'none' }}
 */
export function detectHost() {
  if (typeof window === 'undefined') {
    return { platform: 'standalone', isPlugin: false, confidence: 'none' };
  }
  for (const entry of HOST_REGISTRY) {
    if (registryHit(entry)) {
      return { platform: entry.code, isPlugin: true, confidence: 'frontend' };
    }
  }
  return { platform: 'standalone', isPlugin: false, confidence: 'none' };
}

/** 宿主原生弹窗标题——插件自身的功能名，非说明性文案（R4）。确认与信息提示共用同一标题 */
const HOST_DIALOG_TITLE = '数据包转运';

/**
 * 读取宿主上下文对象（`SillyTavern.getContext()`）。
 * ST 与 Luker 均暴露该全局（Luker `script.js` 亦暴露 `SillyTavern`），
 * 独立态、宿主脚本未就绪或调用抛错时返回 null。
 *
 * 这是读取宿主上下文的**唯一正规出口**（D-01）：业务层（issue-report / settings-store）
 * 只读这里返回的 ctx，不得自行直读 `globalThis.SillyTavern`。
 * @returns {object|null}
 */
export function getHostContext() {
  try {
    const st = globalThis.SillyTavern;
    return st && typeof st.getContext === 'function' ? st.getContext() : null;
  } catch {
    return null;
  }
}

/**
 * 宿主原生确认对话框适配器（L0-11：适配器 + 特性检测 + 静默降级）。
 *
 * 优先使用**官方文档记载**的 `SillyTavern.getContext().Popup.show.confirm(header, text)`，
 * 返回 `Promise<POPUP_RESULT|null>`（ST `popup.js` 与 Luker 同名副本签名一致）。
 * 宿主不可用（独立态 / 非 ST 系宿主 / 脚本未就绪）或调用抛错时，
 * 静默降级为 `window.confirm`，主路径不阻塞、不缺失。
 *
 * @param {string} message 确认文案
 * @returns {Promise<boolean>} 用户是否确认
 */
export async function confirmDialog(message) {
  const ctx = getHostContext();
  const hostConfirm = ctx?.Popup?.show?.confirm;
  const affirmative = ctx?.POPUP_RESULT?.AFFIRMATIVE;
  // 两者齐备才走宿主原生弹窗；POPUP_RESULT 缺失时不猜常量值，直接降级
  if (typeof hostConfirm === 'function' && affirmative !== undefined) {
    try {
      const result = await hostConfirm(HOST_DIALOG_TITLE, message);
      return result === affirmative;
    } catch (err) {
      console.warn('[ST-pack-transfer] 宿主原生确认弹窗不可用，降级为原生 confirm：', err);
    }
  }
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    return window.confirm(message);
  }
  // 无任何确认手段（纯 Node 环境）：拒绝破坏性操作（无确认能力即不授权）
  return false;
}

/**
 * 宿主原生**信息提示**适配器（R5，2026-09-26）。
 *
 * 为什么是 `Popup.show.text` 而不是 `Popup.show.alert`：
 * **官方文档里没有 alert**。`docs.sillytavern.app`（Writing Extensions）只文档化了
 * `Popup.show.confirm` / `.input` / `.text` 三个方法，其中 `.text(header, text)`
 * 被标为 "Information display"——即"只显示一条信息"的那一个。
 * 运行时交叉核对（`research/host-api-check-8003.json`）：`getContext().Popup.show`
 * 的方法键**恰为** `['confirm','input','text']`，与文档一致。
 * ⇒ 按 L1-MR-5（API 事实以官方文档为准、禁止翻源码猜 API），此处用 `.text`；
 *   **不得**由 `.confirm` 的形状外推出一个 `alert`。
 *
 * 降级链与 `confirmDialog` 同构，逐级不抛：宿主 `.text` → `window.alert` → 纯 Node 静默返回。
 * 注意宿主路径是**非阻塞**的（Promise），浏览器 `alert` 是**阻塞**的：
 * 调用方在同步上下文里用 `void alertDialog(...)`，在 async 上下文里 `await`。
 *
 * @param {string} message 提示正文
 * @param {string} [title] 标题，默认插件功能名
 * @returns {Promise<void>}
 */
export async function alertDialog(message, title = HOST_DIALOG_TITLE) {
  const ctx = getHostContext();
  const hostText = ctx?.Popup?.show?.text;
  if (typeof hostText === 'function') {
    try {
      await hostText(title, message);
      return;
    } catch (err) {
      console.warn('[ST-pack-transfer] 宿主原生信息弹窗不可用，降级为原生 alert：', err);
    }
  }
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(message);
  }
  // 无任何提示手段（纯 Node 环境）：静默返回，不阻断调用方
}

/**
 * 宿主存储面板模块的加载地址（**宿主根绝对路径**）。
 *
 * 为何不走 `getContext()`：Luker 的 `public/scripts/storage-inspector.js` 虽导出
 * `openStorageInspector` / `mountStorageInspector` / `createStorageInspector`，
 * 但**没有 `window` 挂载、也没有放进 `getContext()`**（2026-09-25 由 GitHub 源码 +
 * 8003 实机双向核实），全仓唯一调用方是宿主自己的 `public/scripts/user.js:17`。
 *
 * 为何用根绝对路径而非相对路径：宿主把 `public/` 挂在站点根，故该路径与插件自身
 * 安装位置无关（ST 在 `public/scripts/extensions/third-party/**`、
 * Luker 在 `data/<user>/extensions/**` 平铺），跨宿主可用。
 * 实测 `GET https://127.0.0.1:8003/scripts/storage-inspector.js` → **HTTP 200 / 16.4KB**。
 */
const STORAGE_INSPECTOR_MODULE_URL = '/scripts/storage-inspector.js';

/** 模块加载的单次尝试缓存（成功或失败都只试一次；浏览器 module map 本身也会缓存失败） */
let storageInspectorModulePromise = null;

/**
 * 加载宿主 Storage Inspector 模块。任何失败都返回 `null`，**绝不抛出**。
 * @returns {Promise<object|null>} 模块命名空间，或 null
 */
function loadStorageInspectorModule() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null); // 独立态 / Node：无宿主模块可加载
  }
  if (!storageInspectorModulePromise) {
    // @vite-ignore：该路径由宿主在运行期提供，不得被 Vite 打包期解析
    storageInspectorModulePromise = import(/* @vite-ignore */ STORAGE_INSPECTOR_MODULE_URL)
      .catch((err) => {
        console.warn('[ST-pack-transfer] 宿主存储面板模块不可用，降级隐藏入口：', err);
        return null;
      });
  }
  return storageInspectorModulePromise;
}

/* ────────────────────────────────────────────────────────────────────────────
 * Luker 2.9+ 账户窗口（AccountWindow）
 *
 * 2.9 起账户是自绘窗口（`dialog.dw-layer` → `.dw-win` → `.dw`），备份/存储页都在里面；
 * 旧版的 `.userBackupButton` / `.userBackupManager` 已不存在。
 * 模块与 Storage Inspector 一样没有 window 挂载、也不在 getContext() 里，
 * 只能经站点根绝对路径 import；形状校验优先于「加载成功」。
 * 契约见 `.trellis/spec/frontend/luker-2.9-account-window.md`。
 * ──────────────────────────────────────────────────────────────────────────── */
const ACCOUNT_WINDOW_MODULE_URL = '/scripts/account-window.js';
let accountWindowModulePromise = null;

function loadAccountWindowModule() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  if (!accountWindowModulePromise) {
    accountWindowModulePromise = import(/* @vite-ignore */ ACCOUNT_WINDOW_MODULE_URL)
      .catch((err) => {
        console.warn('[ST-pack-transfer] 宿主账户窗口模块不可用，降级旧版入口：', err);
        return null;
      });
  }
  return accountWindowModulePromise;
}

/** 形状判据：导出确实是函数，而不是「模块能加载」。 */
export function hasAccountWindow(mod) {
  return typeof mod?.openAccountWindow === 'function';
}

/**
 * 账户窗口能力显式声明表（禁止用 `platform === 'luker'` 之类推导）。
 * - `true`  = 已确认该宿主有此能力；
 * - `false` = 已确认没有（不发起探测、不产生 404 噪音）；
 * - 未列出  = 未取证 → 探测一次（fail-open），失败再降级。
 */
const HOST_ACCOUNT_WINDOW = Object.freeze({
  st: false,
  luker: true,
  tt: false,
  pt: false,
});

export function accountWindowCapability(platform) {
  if (platform === 'standalone' || !platform) return { supported: false, known: true };
  const declared = HOST_ACCOUNT_WINDOW[platform];
  return { supported: declared === true, known: declared !== undefined };
}

/** 宿主是否提供 2.9+ 账户窗口（独立 Web 态恒 false）。 */
export async function isHostAccountWindowAvailable(platform) {
  const declared = accountWindowCapability(platform);
  if (declared.known) return declared.supported;
  return hasAccountWindow(await loadAccountWindowModule());
}

/**
 * 打开宿主账户窗口并切到指定页。
 *
 * ⚠ `openAccountWindow()` 返回的 Promise 在**窗口关闭时**才 resolve——
 * 这里必须 `void`，不能 `await`（否则调用方会一直挂到用户关窗）。
 *
 * @param {{ tab?: string, view?: string, platform?: string }} [spec]
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function openHostAccountWindow({ tab = 'profile', view, platform } = {}) {
  const declared = accountWindowCapability(platform);
  if (declared.known && !declared.supported) return { ok: false, reason: 'host-missing' };
  const mod = await loadAccountWindowModule();
  if (!hasAccountWindow(mod)) return { ok: false, reason: 'host-missing' };
  try {
    void mod.openAccountWindow(view ? { tab, view } : { tab });
    return { ok: true };
  } catch (err) {
    console.warn('[ST-pack-transfer] 打开宿主账户窗口失败：', err);
    return { ok: false, reason: 'failed' };
  }
}

/**
 * 打开宿主原生存储页并切到 server/browser 分页（配额行点击用）。
 * @param {'server'|'browser'} kind
 * @param {string} [platform]
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function openHostStoragePage(kind = 'server', platform) {
  const opened = await openHostAccountWindow({ tab: 'storage', platform });
  if (!opened.ok) return opened;
  const wanted = kind === 'browser' ? 'browser' : 'server';
  const btn = await waitForCondition(
    () => document.querySelector(`[data-act="storage-kind"][data-kind="${wanted}"]`),
    3000,
  );
  if (!btn) return { ok: false, reason: 'storage-page-missing' };
  try {
    btn.click();
    return { ok: true };
  } catch {
    return { ok: false, reason: 'storage-page-failed' };
  }
}

/**
 * 宿主扩展清单的候选端点（按优先级）。
 *
 * `discover` 是 ST / Luker 客户端自己使用的权威端点（`public/scripts/extensions.js`）；
 * 根路由只作兼容兜底。两者形状无关紧要——统一交给 `normalizeDiscoverResponse` 判定，
 * **形状不认识就换下一个，绝不把它当成空清单**。
 */
const EXTENSION_LIST_ENDPOINTS = Object.freeze([
  '/api/extensions/discover',
  '/api/extensions',
]);

/**
 * 恢复 / 导入后的「扩展清单」统一入口（用户 2026-11-11 裁定）：
 * 不再弹独立安装浮层，而是交给扩展管理 → 宿主 → 安装扩展
 * （同一处控制安装 / 更新 / 指定版本或分支）。由 index.js 注册 `view.openExtensionManager`。
 */
let extensionManifestSink = null;
export function setExtensionManifestSink(handler) {
  extensionManifestSink = typeof handler === 'function' ? handler : null;
}

/** 逐条读取 manifest 的并发上限：宿主可能装了几十个扩展，串行会让按钮长时间无响应。 */
const EXTENSION_MANIFEST_CONCURRENCY = 4;

/** GET JSON（带 CSRF 与有界超时）；失败返回 `{ok:false}`，不抛。 */
async function getJsonBounded(url, label) {
  try {
    const token = await getCsrfToken().catch(() => null);
    const headers = token ? { 'X-CSRF-Token': token } : {};
    const response = await fetchWithTimeout(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers,
    }, { timeoutMs: 10_000, label });
    if (!response.ok) return { ok: false, status: response.status };
    try {
      return { ok: true, data: await response.json() };
    } catch {
      return { ok: false, status: response.status, reason: 'invalid-json' };
    }
  } catch (err) {
    return { ok: false, status: 0, reason: String(err?.message || err) };
  }
}

/** 并发上限内的 map；任一任务失败由调用方自行降级，不中断其它任务。 */
async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 列出宿主已安装的**第三方**扩展（只读；内置 `system` 不参与可安装资产列表）。
 *
 * 数据来源与归一规则：
 * 1. 先读 `discover`（权威），读不到再试根路由；
 * 2. 逐条读 `/scripts/extensions/<name>/manifest.json` 取 `display_name` / `version` / `homePage`；
 * 3. 形状不认识或端点全失败 ⇒ `{ok:false}`，调用方显示「当前宿主未提供扩展清单」；
 * 4. 端点成功但列表为空 ⇒ `ok:true, total:0`（这是**真实空清单**，与「不支持」区分）。
 *
 * @returns {Promise<{
 *   ok:boolean,
 *   items?:Array<object>,
 *   total?:number,
 *   installable?:number,
 *   endpoint?:string,
 *   status?:number,
 *   reason?:string
 * }>}
 */
export async function listHostExtensions(platform) {
  if (typeof fetch !== 'function') return { ok: false, reason: 'no-fetch' };
  const declared = capabilityState('assetList', platform);
  if (declared.known && !declared.supported) {
    return { ok: false, reason: 'host-missing' };
  }

  let discovered = null;
  let endpoint = '';
  let lastStatus = 0;
  let lastReason = '';
  for (const url of EXTENSION_LIST_ENDPOINTS) {
    const response = await getJsonBounded(url, '列出宿主扩展');
    if (!response.ok) {
      lastStatus = response.status || lastStatus;
      lastReason = response.reason || lastReason;
      continue;
    }
    const normalized = normalizeDiscoverResponse(response.data);
    if (!normalized) {
      lastReason = 'shape-unrecognized';
      continue;
    }
    discovered = normalized;
    endpoint = url;
    break;
  }

  if (!discovered) {
    return {
      ok: false,
      status: lastStatus,
      reason: lastReason || (lastStatus ? `http-${lastStatus}` : 'unavailable'),
    };
  }

  // 只取第三方扩展：system 是宿主内置，不应出现在「可安装资产列表」里。
  const candidates = discovered.filter((entry) => entry.sourceType !== 'system');
  const items = await mapWithConcurrency(
    candidates,
    EXTENSION_MANIFEST_CONCURRENCY,
    async (entry) => {
      if (entry.manifest && typeof entry.manifest === 'object') {
        return manifestToExtension(entry.name, entry.manifest, { sourceType: entry.sourceType });
      }
      const manifest = await getJsonBounded(manifestUrlOf(entry.name), '读取扩展 manifest');
      if (!manifest.ok || !manifest.data || typeof manifest.data !== 'object') {
        // manifest 读不到时仍保留目录名：让导出结果是「N 个扩展、0 个可导入」，
        // 而不是凭空消失成一个看起来正常的空清单。
        return {
          ...manifestToExtension(entry.name, {}, { sourceType: entry.sourceType }),
          url: '',
          manifestError: manifest.reason || `http-${manifest.status || 0}`,
        };
      }
      return manifestToExtension(entry.name, manifest.data, { sourceType: entry.sourceType });
    },
  );

  const summary = summarizeExtensions(items);
  return {
    ok: true,
    endpoint,
    items,
    total: summary.total,
    installable: summary.installable,
  };
}

/** POST JSON（带 CSRF 与有界超时）；失败返回 `{ok:false}`，不抛。 */
async function postJsonBounded(url, body, label) {
  try {
    const token = await getCsrfToken().catch(() => null);
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-CSRF-Token'] = token;
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(body && typeof body === 'object' ? body : {}),
    }, { timeoutMs: 10_000, label });
    if (!response.ok) return { ok: false, status: response.status };
    const text = await response.text().catch(() => '');
    if (!text) return { ok: true, data: null };
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: response.status, reason: 'invalid-json' };
    }
  } catch (err) {
    return { ok: false, status: 0, reason: String(err?.message || err) };
  }
}

/**
 * 从 ST 上下文**同步**读取当前用户名（零网络，0ms）。
 *
 * 事实基线（2026-11-19 真机 CDP 实测，TT 2.4.0）：
 *  - TauriTavern 是**单用户桌面应用**，`/api/users/me` 返回
 *    `404 {"error":"Unsupported endpoint: /api/users/me"}`；
 *    `/api/users/list`、`/api/settings/get` 同样 404。
 *  - 但 `SillyTavern.getContext().name1` **同步可得**（实测 `"User"`），
 *    四个宿主（含 TT / PT）都提供该字段。
 *
 * 因此身份识别必须先走同步路径，避免把「端点不存在」错当成「正在读取」而无限重试。
 *
 * @returns {{ok:true, handle:string, name:string, admin:boolean, source:'context'} | null}
 */
function readIdentityFromContext() {
  try {
    const ctx = typeof window !== 'undefined'
      ? (window.SillyTavern?.getContext?.() || window.__TAURITAVERN__?.api?.context)
      : null;
    if (!ctx) return null;
    const name = String(ctx.name1 || ctx.handle || '').trim();
    if (!name) return null;
    return { ok: true, handle: name, name, admin: ctx.admin === true, source: 'context' };
  } catch {
    return null;
  }
}

/**
 * 当前登录用户身份（管理员识别的**唯一**判据是宿主返回的 `admin` 布尔）。
 *
 * 读取顺序（2026-11-19 用户裁定：身份必须在 0.1s 内读到，TT/PT 不该有压力）：
 *  ① **同步**读 ST 上下文 `name1` —— 零网络、0ms，四宿主通用；
 *  ② 同步拿不到才退回 `GET /api/users/me`（ST / Luker 有此端点，TT / PT 没有）。
 *
 * 插件不按用户昵称或平台猜管理员；`admin` 只认宿主返回的布尔 true。
 *
 * @returns {Promise<{ok:boolean, handle?:string, name?:string, admin?:boolean, status?:number, reason?:string, source?:string}>}
 */
export async function readHostIdentity() {
  // ① 同步路径优先：TT / PT 没有 /api/users/me，只能从这里拿。
  const fromCtx = readIdentityFromContext();
  if (fromCtx) return fromCtx;

  if (typeof fetch !== 'function') return { ok: false, reason: 'no-fetch' };
  if (typeof window !== 'undefined' && !detectHost().isPlugin) return { ok: false, reason: 'standalone-web' };
  const res = await getJsonBounded('/api/users/me', '读取当前用户身份');
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    return {
      ok: false,
      status: res.status || 0,
      reason: res.reason || (res.status ? `http-${res.status}` : 'unavailable'),
    };
  }
  return {
    ok: true,
    handle: String(res.data.handle || ''),
    name: String(res.data.name || ''),
    source: 'api',
    /* 只认布尔 true；字符串 "false"/缺省一律按非管理员处理。 */
    admin: res.data.admin === true,
  };
}

/**
 * 管理员专属：列出宿主 `plugins/` 里的服务端插件（只读）。
 *
 * 端点事实：`POST /api/users/plugins/list`（users-admin 路由，`requireAdminMiddleware`），
 * 返回 `{ ok, enabled, pluginsPath, plugins: [{ directory, packageName, version, description, remoteUrl, dependencyStatus }] }`。
 * 非管理员会被宿主拒绝 ⇒ 调用方**不显示分区**，不得伪造空列表。
 *
 * @returns {Promise<{ok:boolean, enabled?:boolean, pluginsPath?:string, plugins?:Array<object>, status?:number, reason?:string}>}
 */
export async function listServerPlugins() {
  if (typeof fetch !== 'function') return { ok: false, reason: 'no-fetch' };
  if (typeof window !== 'undefined' && !detectHost().isPlugin) return { ok: false, plugins: [], reason: 'standalone-web' };
  const res = await postJsonBounded('/api/users/plugins/list', {}, '读取服务端插件');
  if (!res.ok) return { ok: false, status: res.status || 0, reason: res.reason || `http-${res.status || 0}` };
  const data = res.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.plugins)) {
    return { ok: false, status: 200, reason: 'shape-unrecognized' };
  }
  return {
    ok: true,
    enabled: data.enabled === true,
    pluginsPath: String(data.pluginsPath || ''),
    plugins: data.plugins.map((plugin) => ({
      directory: String(plugin?.directory || ''),
      packageName: String(plugin?.packageName || ''),
      version: String(plugin?.version || ''),
      description: String(plugin?.description || ''),
      remoteUrl: String(plugin?.remoteUrl || ''),
      dependencyStatus: plugin?.dependencyStatus && typeof plugin.dependencyStatus === 'object'
        ? plugin.dependencyStatus : null,
    })).filter((plugin) => plugin.directory),
  };
}

/**
 * 服务端插件管理（管理员专属）。端点事实（Luker 上游 `src/endpoints/users-admin.js`，挂载于 /api/users）：
 * - `POST /api/users/plugins/update`  body `{ directory }` → `{ ok, restartRecommended, plugin }`
 * - `POST /api/users/plugins/delete`  body `{ directory }` → `{ ok, restartRecommended, plugin }`
 * - `POST /api/users/plugins/install-dependencies` body `{ directory }` → `{ ok, manager, installed, plugin }`
 * - `POST /api/users/plugins/install` body `{ repoUrl }` → `{ ok, restartRecommended, plugin }`
 * 全部 `requireAdminMiddleware`；失败返回 `{ error }` + 4xx/5xx。
 * @returns {Promise<{ok:boolean, restartRecommended?:boolean, plugin?:object, error?:string, status?:number, reason?:string}>}
 */
export async function serverPluginUpdate(directory) {
  return serverPluginMutation('/api/users/plugins/update', { directory: String(directory || '').trim() });
}
export async function serverPluginDelete(directory) {
  return serverPluginMutation('/api/users/plugins/delete', { directory: String(directory || '').trim() });
}
export async function serverPluginInstallDeps(directory) {
  return serverPluginMutation('/api/users/plugins/install-dependencies', { directory: String(directory || '').trim() });
}
export async function serverPluginInstall(repoUrl) {
  return serverPluginMutation('/api/users/plugins/install', { repoUrl: String(repoUrl || '').trim() });
}
async function serverPluginMutation(endpoint, body) {
  if (typeof fetch !== 'function') return { ok: false, reason: 'no-fetch' };
  const firstValue = Object.values(body)[0];
  if (!firstValue) return { ok: false, error: 'missing-parameter' };
  const res = await postJsonBounded(endpoint, body, '管理服务端插件');
  if (!res.ok) {
    return {
      ok: false,
      status: res.status || 0,
      reason: res.reason || `http-${res.status || 0}`,
      error: String(res.data?.error || ''),
    };
  }
  return {
    ok: true,
    restartRecommended: res.data?.restartRecommended === true,
    plugin: res.data?.plugin || null,
  };
}

/**
 * 读取宿主已装扩展的本地 Git 状态（只读）：分支 / HEAD / 是否最新 / origin，以及分支列表。
 *
 * - `POST /api/extensions/version` → `{ currentBranchName, currentCommitHash, isUpToDate, remoteUrl, remoteCommitHash }`；
 * - `POST /api/extensions/branches` → `[{ name, commit, current, label }]`。
 *
 * 宿主对「不是 Git 仓库 / HEAD 为空」不会报错，而是回空字符串 —— 这正是「历史已丢失」的事实，
 * 调用方必须如实展示，不得伪造提交。工作区状态（未提交改动）宿主**没有**只读端点，
 * 因此固定返回 `workingTree.supported=false`。
 *
 * @param {string} name 扩展目录名
 * @param {{global?:boolean}} [options]
 */
export async function readHostExtensionGit(name, { global = false } = {}) {
  const extensionName = String(name || '').trim();
  if (!extensionName) return { ok: false, reason: 'bad-name' };
  if (typeof fetch !== 'function') return { ok: false, reason: 'no-fetch' };
  const body = { extensionName, global: !!global };
  const [version, branches] = await Promise.all([
    postJsonBounded('/api/extensions/version', body, '读取扩展 Git 版本'),
    postJsonBounded('/api/extensions/branches', body, '读取扩展分支'),
  ]);
  const versionData = version.ok && version.data && typeof version.data === 'object' ? version.data : null;
  const historyLost = !versionData || !String(versionData.currentCommitHash || '').trim();
  return {
    ok: !!versionData || branches.ok,
    historyLost,
    version: versionData,
    versionReason: version.ok ? '' : (version.reason || `http-${version.status || 0}`),
    branches: branches.ok && Array.isArray(branches.data) ? branches.data : [],
    branchesReason: branches.ok ? '' : (branches.reason || `http-${branches.status || 0}`),
    workingTree: { supported: false, reason: 'host-endpoint-absent' },
  };
}

/**
 * 判定宿主 Storage Inspector 模块命名空间是否可用（纯函数，便于单测）。
 *
 * 判据是「导出确实是函数」而非「模块能加载」——宿主版本升级后导出名可能变化，
 * 只判断加载成功会让 `btn.hidden = false` 暴露一个点了没反应的死按钮。
 *
 * @param {object|null|undefined} mod 动态 import 得到的模块命名空间
 * @returns {boolean}
 */
export function hasStorageInspector(mod) {
  return typeof mod?.openStorageInspector === 'function';
}

/**
 * 探测宿主原生存储面板是否可用（决定 `#btn-storage-inspector` 是否解除 hidden）。
 * @returns {Promise<boolean>}
 */
export async function isStorageInspectorAvailable() {
  return hasStorageInspector(await loadStorageInspectorModule());
}

/**
 * 唤起宿主原生存储面板（Luker Storage Inspector）。
 *
 * `dataSource` 形状取自宿主源码契约（`storage-inspector.js`）：
 *   `@param {{kind:'self'} | {kind:'any', target:string}} dataSource`
 * 官方调用点即 `openStorageInspector({ kind: 'self' })`（`user.js:2361`）——
 * **不需要**构造 `RestProvider` 实例，函数内部自行 `new RestProvider(dataSource)`。
 * 该面板的 mutator 是 `ThrowingMutator`，即**只读**，不会写宿主数据。
 *
 * @returns {Promise<boolean>} 是否成功唤起（false 时调用方保持静默——按钮本就不该可见）
 */
export async function openStorageInspector() {
  const mod = await loadStorageInspectorModule();
  if (!hasStorageInspector(mod)) return false;
  try {
    await mod.openStorageInspector({ kind: 'self' });
    return true;
  } catch (err) {
    console.warn('[ST-pack-transfer] 唤起宿主存储面板失败：', err);
    return false;
  }
}

/**
 * 读取当前宿主的存储用量与配额（只读）。
 *
 * 经宿主自己的 Storage Inspector 模块（`RestProvider`），**不臆造端点**：
 * 只有提供 `/scripts/storage-inspector.js` 的宿主（当前为 Luker）能读到；
 * 模块不存在、导出缺失或调用失败一律返回 `null`，调用方按「宿主未提供读数」显示。
 *
 * @returns {Promise<{ used: number, total: number|null }|null>}
 */
export async function readHostStorageQuota() {
  const mod = await loadStorageInspectorModule();
  if (typeof mod?.RestProvider === 'function') {
    try {
      const provider = new mod.RestProvider({ kind: 'self' });
      const resp = await provider.fetch([]);
      // 宿主 JSDoc 的规范形状是 `{ quota: { usedBytes, quotaBytes } }`；
      // 兼容旧版/变体把字段直接挂在顶层的情况，但不猜测其它命名。
      const quota = resp?.quota || resp;
      const used = quota?.usedBytes;
      if (typeof used === 'number' && used >= 0) {
        const total = typeof quota?.quotaBytes === 'number' ? quota.quotaBytes : null;
        return { used, total };
      }
    } catch (err) {
      logger.warn(`宿主存储配额读取失败: ${err.message}`);
    }
  }
  // 模块不可用/形状变化时的同源兜底：Luker 原生 Storage Inspector 用的就是这个端点。
  return readLukerStorageQuotaDirect();
}

/** Luker `/api/users/storage/inspect` 的同源兜底（只读，只取 quota）。 */
async function readLukerStorageQuotaDirect() {
  try {
    const token = await getCsrfToken();
    const res = await fetch('/api/users/storage/inspect', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-CSRF-Token': token } : {}),
      },
      body: JSON.stringify({ path: [] }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const quota = data?.quota || data;
    const used = quota?.usedBytes;
    if (typeof used !== 'number' || used < 0) return null;
    const total = typeof quota?.quotaBytes === 'number' ? quota.quotaBytes : null;
    return { used, total };
  } catch {
    return null;
  }
}

/**
 * 宿主存储审查能力显式声明表（与 HOST_ACCOUNT_WINDOW 同一口径：禁止按平台猜测）。
 * `false` = 已确认没有（面板显示「未提供」，不发起探测）；`true` = 已确认有。
 */
const HOST_STORAGE_INSPECT = Object.freeze({
  st: false,
  luker: true,
  tt: false,
  pt: false,
});

export function hostStorageInspectCapability(platform) {
  if (platform === 'standalone' || !platform) return { supported: false, known: true };
  const declared = HOST_STORAGE_INSPECT[platform];
  return { supported: declared === true, known: declared !== undefined };
}

/**
 * 读取宿主存储审查的一层结果（只读）。
 *
 * - 优先复用宿主自带模块的 `RestProvider`（L0–L4 的目录遍历全在宿主侧）；
 * - 模块不可用时走同源端点兜底；
 * - 两侧都失败则抛错（带 `code` / `status`），由面板显示「原因 + 重试」，绝不伪造空数据。
 *
 * @param {string[]} [pathArr]
 * @returns {Promise<object>}`InspectorResponse`（见交接文档 §四）
 */
export async function fetchHostStorageInspect(pathArr = []) {
  const path = Array.isArray(pathArr) ? pathArr.map(String) : [];
  const mod = await loadStorageInspectorModule();
  if (typeof mod?.RestProvider === 'function') {
    try {
      const provider = new mod.RestProvider({ kind: 'self' });
      return await provider.fetch(path);
    } catch (err) {
      console.warn('[ST-pack-transfer] 宿主存储审查模块读取失败，改用同源端点：', err);
    }
  }
  return fetchHostStorageInspectDirect(path);
}

async function fetchHostStorageInspectDirect(path) {
  const token = await getCsrfToken();
  const response = await fetchWithTimeout('/api/users/storage/inspect', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-CSRF-Token': token } : {}),
    },
    body: JSON.stringify({ path }),
  }, { timeoutMs: 15_000, label: 'hostStorageInspect' });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const err = new Error(body?.error?.message || response.statusText || `HTTP ${response.status}`);
    err.code = body?.error?.code || 'E_UNKNOWN';
    err.status = response.status;
    throw err;
  }
  return response.json();
}

/**
 * 通过服务端 /version 端点二次校验宿主类型（第 2 级复核，R-A4）
 *
 * 实测响应形状（research/host-probe-results.md + 2026-10-14 四宿主取证）：
 * - Luker: { agent: "Luker:2.7.0:...", stCompatVersion, pkgVersion, ... }
 * - TT/PT: { agent: "…:TauriTavern" / "…:PureTavern", ... }
 * - ST:    { version: "1.18.0" }（老形状，无 agent 字段）
 *
 * @param {'st'|'luker'|'tt'|'pt'|'unknown'|'standalone'} frontendPlatform detectHost() 的前端判定结果
 * @returns {Promise<{ platform: 'st'|'luker'|'tt'|'pt'|'standalone', verified: boolean, version?: string }>}
 */
export async function verifyHostPlatform(frontendPlatform) {
  let data = null;
  try {
    const response = await fetch('/version', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
  } catch (err) {
    logger.info(`服务端 /version 校验不可达 (${err.message})，保留前端判定: ${frontendPlatform}`);
    return { platform: frontendPlatform, verified: false };
  }

  let endpointPlatform = 'standalone';
  if (data && typeof data === 'object') {
    const agent = typeof data.agent === 'string' ? data.agent : '';
    // TT/PT 先判：两者的 agent 串可能同时含 ST 兼容字样，特征子串更具辨别力
    const ttHit = HOST_REGISTRY.find((e) => e.code === 'tt' && e.agentIncl && agent.includes(e.agentIncl));
    const ptHit = HOST_REGISTRY.find((e) => e.code === 'pt' && e.agentIncl && agent.includes(e.agentIncl));
    if (ttHit) {
      endpointPlatform = 'tt';
    } else if (ptHit) {
      endpointPlatform = 'pt';
    } else if (agent.startsWith('Luker') || 'stCompatVersion' in data) {
      endpointPlatform = 'luker';
    } else if (agent.startsWith('SillyTavern') || ('version' in data && !('stCompatVersion' in data))) {
      endpointPlatform = 'st';
    } else if (typeof data.pkgVersion === 'string') {
      // 有 pkgVersion 但 agent 不可识别：按版本主号兜底
      endpointPlatform = data.pkgVersion.startsWith('1.') ? 'st' : 'luker';
    } else {
      // 响应形如宿主（/version OK 且为对象）但映射不上任何注册项 → 未登记宿主兜底 unknown
      // （能力表按 unknown 处理：known=false 保守路径，置灰而非隐藏）
      endpointPlatform = 'unknown';
    }
  }

  // 徽标展示用短版本号：Luker agent 形如 "Luker:2.7.0:Cohee#1207" → 取 "2.7.0"
  let version = data?.agent ?? data?.version ?? data?.pkgVersion ?? null;
  if (typeof version === 'string' && version.includes(':')) {
    const seg = version.split(':')[1];
    if (seg) version = seg;
  }
  if (endpointPlatform !== frontendPlatform) {
    logger.warn(`宿主类型前端判定 (${frontendPlatform}) 与服务端校验 (${endpointPlatform}) 不一致，以服务端为准。版本: ${version ?? '未知'}`);
  } else {
    logger.info(`宿主类型服务端校验一致: ${endpointPlatform} (版本: ${version ?? '未知'})`);
  }
  return { platform: endpointPlatform, verified: true, version: version || undefined };
}

/**
 * 导出后软校验：按宿主类型检查数据包形状是否与预期一致
 * - Luker 导出包含 manifest.json (schemaVersion+selection)
 * - ST 导出为全量摊平包，不含 manifest.json
 * 校验失败仅告警，不阻断流程。
 * @param {Blob} blob 宿主导出的 Zip 数据包
 * @param {'st'|'luker'} platform 宿主类型
 */
export async function validateBackupShape(blob, platform) {
  try {
    const reader = await zipIo.openReader(blob);
    let hasManifest = false;
    for await (const entry of reader.entries()) {
      if (entry.fileName === 'manifest.json') {
        hasManifest = true;
        break;
      }
      // 只扫前几十个条目名即可判定，避免大包全量遍历
      if (entry.fileName.startsWith('characters/') || entry.fileName.startsWith('settings')) break;
    }
    await reader.close();

    if (platform === 'luker' && !hasManifest) {
      logger.warn('宿主类型为 Luker，但导出数据包缺少 manifest.json —— 宿主识别可能有误，请检查宿主徽标');
    } else if (platform === 'st' && hasManifest) {
      logger.warn('宿主类型为 ST，但导出数据包含 manifest.json —— 宿主识别可能有误，请检查宿主徽标');
    }
  } catch (err) {
    logger.info(`导出包形状软校验跳过: ${err.message}`);
  }
}

/**
 * 从宿主官方前端 API 读 CSRF Token（**纯增强**，读不到返回 `null` 即回退 `/csrf-token`）。
 *
 * `getContext().getRequestHeaders()` 是宿主官方公开路径（本仓 `host-capabilities.md`
 * 已确立「取能力的唯一合法路径是 getContext()」）；2026-09-25 实测两宿主均存在且含该头。
 * 防御式访问：宿主脚本未就绪 / 非浏览器环境（Node/Vitest）一律 `null`，绝不抛出。
 * @returns {string|null}
 */
function readContextCsrfToken() {
  try {
    const ctx = globalThis.SillyTavern?.getContext?.();
    const token = ctx?.getRequestHeaders?.()?.['X-CSRF-Token'];
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/**
 * 获取宿主 CSRF Token（短超时兜底，避免宿主挂起时永久 pending）
 */
export async function getCsrfToken({ signal } = {}) {
  const fromContext = readContextCsrfToken();
  if (fromContext) return fromContext;
  if (typeof window !== 'undefined' && !detectHost().isPlugin) return null;
  const response = await fetchWithTimeout('/csrf-token', { credentials: 'same-origin' }, {
    timeoutMs: SHORT_FETCH_TIMEOUT_MS,
    signal,
    label: '获取 CSRF token',
  });
  if (!response.ok) throw new Error(`获取 CSRF token 失败: ${response.status}`);
  const data = await response.json();
  return data.token;
}

/**
 * ── 宿主 `user/files` 适配器（私有配置「传云」） ──
 *
 * 端点与请求形态以宿主公开实现为准（2026-10-27 核对 SillyTavern `src/endpoints/files.js`
 * 与 `public/scripts/chats.js`）：
 *   · `POST /api/files/upload`  body `{ name, data:<原始 base64>}` → `{ path }`（客户端相对路径）
 *   · `POST /api/files/delete`  body `{ path }`（必须落在 `user/files` 内）
 *   · `POST /api/files/verify`  body `{ urls: [] }`
 * 没有列表端点：文件名由本插件自持，下载走静态 `/user/files/<name>`。
 *
 * 纯前端降级（L0-11）：非 ST/Luker、无 CSRF、请求失败一律返回 `{ok:false, reason}`，
 * 调用方只提示、不阻塞主路径。
 */
export const USER_FILES_ENDPOINTS = Object.freeze({
  upload: '/api/files/upload',
  delete: '/api/files/delete',
  verify: '/api/files/verify',
});

/** 宿主上传接口的请求体上限（base64 会使实际 body 约为文件的 4/3）。 */
export const USER_FILE_MAX_BYTES = 500 * 1024 * 1024;

export function userFilesSupported(platform) {
  return platform === 'st' || platform === 'luker';
}

/**
 * 宿主是否提供三种可切换存储后端（fs/postgres/mysql/sqlite）。
 * 事实（workbench-view 既有判据）：仅 Luker 有这些后端，其余宿主只有单一文件系统存储。
 * 业务层据此显示/隐藏引擎选择器、切换引擎，不自行按宿主码分支（D-01）。
 */
export function hostHasStorageEngines(platform) {
  return platform === 'luker';
}

/** 宿主 `validateAssetFileName` 只接受 `[a-zA-Z0-9._-]`；越界字符替换为下划线。 */
export function sanitizeUserFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  return safe;
}

export function userFileUrl(name) {
  return `/user/files/${encodeURIComponent(name)}`;
}

async function blobToRawBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
}

/**
 * 上传到宿主 `user/files`。
 * @returns {Promise<{ok:true, name:string, path:string} | {ok:false, reason:string, detail?:string}>}
 */
export async function uploadUserFile(name, blob, { platform = null, signal } = {}) {
  if (platform && !userFilesSupported(platform)) return { ok: false, reason: 'unsupported-host' };
  const safe = sanitizeUserFileName(name);
  if (!safe) return { ok: false, reason: 'invalid-name' };
  if (typeof Blob === 'undefined' || !(blob instanceof Blob)) return { ok: false, reason: 'invalid-blob' };
  if (blob.size > USER_FILE_MAX_BYTES) return { ok: false, reason: 'too-large' };
  try {
    const token = await getCsrfToken({ signal });
    const response = await fetchWithTimeout(USER_FILES_ENDPOINTS.upload, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-CSRF-Token': token } : {}) },
      body: JSON.stringify({ name: safe, data: await blobToRawBase64(blob) }),
      signal,
    }, { timeoutMs: UPLOAD_TIMEOUT_MS, signal, label: '上传到 user/files' });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return { ok: false, reason: `http-${response.status}`, detail };
    }
    const data = await response.json().catch(() => ({}));
    return { ok: true, name: safe, path: data.path || userFileUrl(safe) };
  } catch (err) {
    return { ok: false, reason: 'request-failed', detail: err?.message || String(err) };
  }
}

/** 删除宿主 `user/files` 里的文件（路径必须是上传时返回的客户端相对路径）。 */
export async function deleteUserFile(filePath, { platform = null, signal } = {}) {
  if (platform && !userFilesSupported(platform)) return { ok: false, reason: 'unsupported-host' };
  if (!filePath) return { ok: false, reason: 'invalid-path' };
  try {
    const token = await getCsrfToken({ signal });
    const response = await fetchWithTimeout(USER_FILES_ENDPOINTS.delete, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-CSRF-Token': token } : {}) },
      body: JSON.stringify({ path: filePath }),
      signal,
    }, { timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '删除 user/files 文件' });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return { ok: false, reason: `http-${response.status}`, detail };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'request-failed', detail: err?.message || String(err) };
  }
}

/** 让宿主核对文件是否仍在（`/api/files/verify`）。 */
export async function verifyUserFiles(urls, { platform = null, signal } = {}) {
  if (platform && !userFilesSupported(platform)) return { ok: false, reason: 'unsupported-host' };
  const list = (urls || []).filter(Boolean);
  if (!list.length) return { ok: true, urls: [] };
  try {
    const token = await getCsrfToken({ signal });
    const response = await fetchWithTimeout(USER_FILES_ENDPOINTS.verify, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-CSRF-Token': token } : {}) },
      body: JSON.stringify({ urls: list }),
      signal,
    }, { timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '校验 user/files 文件' });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return { ok: false, reason: `http-${response.status}`, detail };
    }
    const data = await response.json().catch(() => ({}));
    /* 宿主返回 `{ "<url>": true|false }`（见 `src/endpoints/files.js` 的 /verify）。 */
    const verified = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return { ok: true, verified };
  } catch (err) {
    return { ok: false, reason: 'request-failed', detail: err?.message || String(err) };
  }
}

/**
 * 获取当前登录用户句柄（短超时兜底）
 *
 * ⚠ **该端点是句柄的唯一权威来源**（2026-09-25 认证态实测：Luker 与 ST 均 200，
 * 返回 `{handle:'default-user',…}`）。**不要**改用 `getContext().name1`——那是
 * **用户人设名**（本机实测为中文名），当成句柄会把数据包写进错误目录。
 * 取证见任务 `09-25-batch-restore-luker-endpoint/research/host-endpoint-facts.md`。
 */
export async function getHandle({ signal } = {}) {
  const response = await fetchWithTimeout('/api/users/me', { credentials: 'same-origin' }, {
    timeoutMs: SHORT_FETCH_TIMEOUT_MS,
    signal,
    label: '获取当前用户',
  });
  if (!response.ok) throw new Error(`获取当前用户失败: ${response.status}`);
  const data = await response.json();
  return data.handle;
}

/**
 * OPFS 可用性特性检测（仅浏览器；Node/Vitest 环境直接 false）
 * @returns {boolean}
 */
export function supportsOpfs() {
  try {
    return typeof navigator !== 'undefined'
      && typeof navigator.storage?.getDirectory === 'function';
  } catch {
    return false;
  }
}

/**
 * 打开 OPFS 临时目录（默认 fetch-tmp）中的文件句柄
 * @param {string} name
 * @param {boolean} [create=true]
 * @param {string} [dirName='fetch-tmp']
 * @param {object} [opts] { quiet?: boolean } —— 预期内的「文件不存在」（如续传读侧
 *   create:false 探测半成品）传 quiet:true，不打 WARN：缺文件=正常降级，不是故障。
 * @returns {Promise<FileSystemFileHandle|null>} OPFS 不可用时返回 null
 */
export async function opfsTmpHandle(name, create = true, dirName = 'fetch-tmp', { quiet = false } = {}) {
  if (!supportsOpfs()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    return await dir.getFileHandle(name, { create });
  } catch (err) {
    if (!quiet) logger.warn(`OPFS 文件句柄获取失败 (${err.message})，回退内存模式`);
    return null;
  }
}

/**
 * 清理 OPFS 目录下的临时文件（不存在时静默）
 * @param {string} name
 * @param {string} [dirName='fetch-tmp']
 */
export async function opfsTmpCleanup(name, dirName = 'fetch-tmp') {
  if (!supportsOpfs()) return;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: false });
    await dir.removeEntry(name);
    logger.info(`OPFS 临时包已清理: ${dirName}/${name}`);
  } catch {
    // 文件不存在或目录不可达：无需清理
  }
}

/**
 * OPFS 句柄 → File（供 convert/zip.js 直接消费）
 * @param {FileSystemFileHandle} handle
 * @returns {Promise<File>}
 */
export async function opfsHandleToFile(handle) {
  return handle.getFile();
}

/**
 * 从当前酒馆端点拉取细粒度或全量备份 Zip（三段式进度版）
 *
 * 阶段1 宿主生成：TTFB 前等待（宿主打包数据）
 * 阶段2 传输：response.body 流式读取，按 Content-Length 估算百分比
 * 阶段3 插件处理：由调用方 transform 阶段接管（onProgress 回调透传）
 *
 * 浏览器且有 OPFS 时直写临时文件（GB 级包零内存缓冲），返回句柄描述
 * { kind:'opfs', name, size, handle }；否则维持内存 Blob 路径。
 *
 * 暂停/中止：signal.aborted 时 — OPFS 路径先 close 保住半成品（暂停语义：
 * 半成品保留给续传），随后抛 AbortError；调用方 pause 前用 onCheckpoint 落清单。
 * 续传：resumeCheckpoint.receivedBytes > 0 时先尝试 Range 请求从断点接（追加写
 * OPFS）；响应非 206 或端点不支持 → 整包重拉（半成品作废，logger.warn 提示）。
 *
 * @param {'st'|'luker'} platform
 * @param {Record<string, boolean>} [selection] 细粒度类目选择
 * @param {object} [options]
 * @param {function(string, number, number, string=, number=): void} [options.onPhase] 阶段回调 (phase, received, total, opfsName?, currentBps?)
 * @param {string} [options.taskId] 任务标识（OPFS 临时文件名，默认按时间戳）
 * @param {AbortSignal} [options.signal] 中止信号（透传 fetch 与 reader 循环）
 * @param {{receivedBytes?: number, totalBytes?: number, opfsName?: string|null}} [options.resumeCheckpoint] 断点清单
 * @param {{begin: Function, end: Function}} [options.timings] 分段计时记录器（`createStageRecorder()`）；
 *   不传即零行为变化。标记 `credentials` / `host-generate` / `transfer` 三段。
 * @param {number} [options.stallTimeoutMs] 传输**停滞**上限（两次字节之间的最大间隔）；
 *   默认 `DOWNLOAD_STALL_TIMEOUT_MS`，传 `0` 关闭守卫。
 * @param {string} [options.opfsDirName='fetch-tmp'] OPFS 目录（`packages` 用于持久化的宿主导出包）。
 * @param {number} [options.writeBlockBytes=8388608] OPFS 合并写块大小；把逐块小写合并成大块，
 *   避免 Windows/Chromium 下每次 16–64KB 写入的固定开销把吞吐压到 1MB/s 量级。
 * @returns {Promise<Blob|{kind:'opfs', name:string, dir:string, size:number, handle:FileSystemFileHandle}>}
 */
/**
 * Authority ST 选择性备份增强——特性检测（L0-11 唯一探测点）。
 *
 * ST 原生 `/api/users/backup` 忽略 selection（必全量）；Authority 装了
 * `st-backup` 端点时（probe 响应带 `stBackup: true` 标记）提供类目级选择。
 * **未装（404）/ 无标记 / 探测失败 ⇒ 一律 `{supported:false}`**，调用方回退
 * 原生路径，纯前端主路径零依赖后端（探测有短超时兜底，不阻塞）。
 */
export async function probeAuthorityStBackup({ signal } = {}) {
  try {
    const response = await fetchWithTimeout('/api/plugins/authority/probe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }, {
      timeoutMs: SHORT_FETCH_TIMEOUT_MS,
      signal,
      label: '探测 Authority 增强通道',
    });
    if (!response.ok) return { supported: false, reason: `probe ${response.status}` };
    const data = await response.json();
    const supported = data?.stBackup === true;
    return { supported, reason: supported ? 'Authority 选择性备份' : '无 stBackup 标记' };
  } catch {
    return { supported: false, reason: 'Authority 不可达' };
  }
}

export async function fetchHostBackup(platform, selection = null, {
  onPhase, taskId, signal, resumeCheckpoint,
  timings = null, stallTimeoutMs = DOWNLOAD_STALL_TIMEOUT_MS,
  opfsDirName = 'fetch-tmp', writeBlockBytes = 8 * 1024 * 1024,
} = {}) {
  const t0 = performance.now();
  const nowMs = () => performance.now();
  const fmtMs = (ms) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);
  logger.info(`正在连接宿主 [${platform.toUpperCase()}] 获取授权凭证...`);
  const credStart = nowMs();
  timings?.begin(STAGE_LABELS.CREDENTIALS);
  const [token, handle] = await Promise.all([getCsrfToken(), getHandle()]);
  const credMs = nowMs() - credStart;
  timings?.end(STAGE_LABELS.CREDENTIALS);

  const sel = selection ? { ...selection } : { ...FULL_SELECTION };
  const selectedKeys = Object.keys(sel).filter((key) => sel[key]);
  logger.info(`宿主拉取开始 [${platform}] · 用户 ${handle} · 选择 ${selectedKeys.length} 类: ${selectedKeys.join(',') || '无'} · 凭证 ${fmtMs(credMs)}`);
  const body = platform === 'luker'
    ? { handle, selection: sel }
    : { handle, selection: sel };

  logger.info(`向宿主发起数据包导出请求 (用户: ${handle})...`);
  onPhase?.('host-generating', 0, 0);

  // 宿主打包阶段（TTFB 之前）**刻意不设停滞上限**：GB 级备份的生成耗时本就可能很长，
  // 对它设固定阈值只会误杀正常导出。这一段只受用户取消影响（见 async-bounds.md）。
  timings?.begin(STAGE_LABELS.HOST_GENERATE);

  // 续传：优先 Range 从断点接（追加写 OPFS 半成品）
  let resumeBytes = Math.max(0, resumeCheckpoint?.receivedBytes || 0);
  let resumeOpfsName = resumeCheckpoint?.opfsName || null;
  let useRangeResume = resumeBytes > 0 && supportsOpfs() && Boolean(resumeOpfsName);

  // 断点自洽校验（失败即弃续传、从头拉，避免拼出损坏包）：
  // ① receivedBytes 必须小于断点记录的总长度（等于/超过=已下完或数据错乱）；
  // ② OPFS 半成品实际大小必须精确等于 receivedBytes（被截断/多写都不可续）。
  if (useRangeResume) {
    const declaredTotal = Number(resumeCheckpoint.totalBytes) || 0;
    let partialSize = -1;
    try {
      const partialHandle = await opfsTmpHandle(resumeOpfsName, false, 'fetch-tmp', { quiet: true });
      if (partialHandle) partialSize = (await partialHandle.getFile()).size;
    } catch { /* 读不到半成品即视为不可用 */ }
    if (!(declaredTotal > 0) || resumeBytes >= declaredTotal || partialSize !== resumeBytes) {
      logger.warn(`续传断点校验失败（已收 ${resumeBytes} / 声明 ${declaredTotal} / 半成品实际 ${partialSize}），弃续传并整包重拉`);
      await opfsTmpCleanup(resumeOpfsName);
      useRangeResume = false;
      resumeBytes = 0;
      resumeOpfsName = null;
    }
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { 'X-CSRF-Token': token } : {}),
  };
  if (useRangeResume) headers.Range = `bytes=${resumeBytes}-`;

  // Authority ST 增强通道（L0-11 适配器：装了增强、未装/失败回退原生全量）。
  // 增强端点给类目级选择（ST 原生端点忽略 selection 必全量）；会话用户由
  // Authority 侧 session 提供，body 只需 selection。
  let requestUrl = '/api/users/backup';
  let requestBody = JSON.stringify(body);
  let viaAuthority = false;
  if (platform === 'st') {
    const enhanced = await probeAuthorityStBackup({ signal });
    if (enhanced.supported) {
      requestUrl = '/api/plugins/authority/host/st-backup';
      requestBody = JSON.stringify({ selection: sel });
      viaAuthority = true;
    }
  }

  const requestStart = nowMs();
  let response = await fetch(requestUrl, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: requestBody,
    signal,
  });

  // 增强通道任何失败（探测过但请求失败/中途撤载）⇒ 静默回退原生全量路径再试一次
  // （L0-11：增强不可用绝不让纯前端主路径失败；原生是 ST 的既定语义——全量+插件内过滤）。
  if (!response.ok && viaAuthority) {
    logger.warn(`Authority 增强通道不可用 (${response.status})，回退宿主原生全量拉取`);
    viaAuthority = false;
    response = await fetch('/api/users/backup', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  }

  if (!response.ok) {
    let detail = '';
    try {
      const errJson = await response.json();
      detail = errJson.error ?? '';
    } catch {
      // 忽略非 JSON 响应
    }
    const err = new Error(`备份请求失败 (${response.status})${detail ? `: ${detail}` : ''}`);
    logger.error('宿主数据包导出失败', err);
    throw err;
  }

  const ttfbMs = nowMs() - requestStart;
  const declaredLength = Number(response.headers.get('Content-Length')) || 0;
  logger.info(`宿主已响应 · HTTP ${response.status} · TTFB(打包) ${fmtMs(ttfbMs)} · ${declaredLength > 0 ? `包体 ${(declaredLength / 1048576).toFixed(1)} MB` : '无 Content-Length（chunked）'}`);

  let appendFromByte = 0;
  let opfsName = '';
  if (useRangeResume && response.status === 206) {
    // 206 必须自证续传起点：Content-Range 形如 "bytes <start>-<end>/<total>"，
    // 起点若与 resumeBytes 不符（端点误解/多段/错位），续传会拼出损坏包 ⇒ 弃续传从头拉。
    const contentRange = response.headers.get('Content-Range')
      || response.headers.get('content-range') || '';
    const match = /^bytes\s+(\d+)-/i.exec(contentRange.trim());
    const rangeStart = match ? Number(match[1]) : -1;
    if (rangeStart === resumeBytes) {
      // Range 续传成立：追加到既有半成品
      opfsName = resumeOpfsName;
      appendFromByte = resumeBytes;
      logger.info(`宿主支持 Range 续传，从断点 ${formatBytes(resumeBytes)} 处继续接收`);
    } else {
      logger.warn(`206 Content-Range 起点 ${rangeStart} 与断点 ${resumeBytes} 不符，弃续传整包重拉`);
      await opfsTmpCleanup(resumeOpfsName);
      useRangeResume = false;
      resumeBytes = 0;
    }
  } else if (useRangeResume) {
    // 非 206：端点不支持（Luker archiver 动态流大概率不支持）→ 整包重拉
    logger.warn('宿主端点不支持 Range 续传（响应非 206），半成品作废，整包重拉');
    await opfsTmpCleanup(resumeOpfsName);
    useRangeResume = false;
    resumeBytes = 0;
  }

  // 流式读取：宿主生成耗时体现在 TTFB，传输耗时体现为 body 逐块到达
  const contentLength = Number(response.headers.get('Content-Length')) || 0;
  // 206 响应的 Content-Length 是剩余长度
  const transferTotal = response.status === 206 && contentLength > 0
    ? contentLength + appendFromByte
    : contentLength;

  // OPFS 直写路径：GB 级包零内存缓冲；句柄描述返回给下游按需 getFile()
  let opfsHandle = null;
  const effectiveOpfsDir = useRangeResume ? 'fetch-tmp' : opfsDirName;
  if (supportsOpfs()) {
    opfsName = opfsName || `${taskId || `backup_${Date.now()}`}.zip`;
    opfsHandle = await opfsTmpHandle(opfsName, true, effectiveOpfsDir);
    if (opfsHandle) {
      logger.info(`OPFS 可用，数据包流式直写: ${effectiveOpfsDir}/${opfsName}`);
    }
  } else {
    logger.warn('OPFS 不可用（非 localhost 的 http 访问或浏览器不支持）——整包将读入内存；GB 级包会显著变慢');
  }

  let blob = null;
  // 续传追加：必须以 keepExistingData 打开，否则 createWritable() 默认清空文件，
  // 断点前的字节会丢失（仓内 zip-append.js 同款模式）。
  const writable = opfsHandle
    ? await opfsHandle.createWritable({ keepExistingData: appendFromByte > 0 })
    : null;
  if (writable && appendFromByte > 0) {
    // 定位到断点再写：后续 write 从此处追加，不覆盖半成品头部
    if (typeof writable.seek === 'function') {
      await writable.seek(appendFromByte);
    } else {
      // 无 seek 的兼容回退：写零长度块定位（部分实现支持 {at}）
      await writable.write(new Uint8Array(0), { at: appendFromByte });
    }
  } else if (writable) {
    // 全新拉取：清空既有同名半成品（Range 追加路径保留内容）
    await writable.truncate(0);
  }

  // 合并写块：逐块 16–64KB 直写 OPFS 在 Windows/Chromium 上固定开销极高（实测把吞吐压到 ~1MB/s）。
  const WRITE_BLOCK = Math.max(1024 * 1024, writeBlockBytes || 0);
  let pendingChunks = [];
  let pendingBytes = 0;
  let writeMs = 0;
  let writeCalls = 0;
  const flushPending = async () => {
    if (!pendingBytes) return;
    let block;
    if (pendingChunks.length === 1) {
      block = pendingChunks[0];
    } else {
      block = new Uint8Array(pendingBytes);
      let at = 0;
      for (const chunkBytes of pendingChunks) {
        block.set(chunkBytes, at);
        at += chunkBytes.length;
      }
    }
    pendingChunks = [];
    pendingBytes = 0;
    const writeStart = nowMs();
    await writable.write(block);
    writeMs += nowMs() - writeStart;
    writeCalls += 1;
  };

  try {
    if (response.body && typeof response.body.getReader === 'function') {
      onPhase?.('transferring', appendFromByte, transferTotal, opfsHandle ? opfsName : undefined);
      timings?.end(STAGE_LABELS.HOST_GENERATE); // 首字节已到 ⇒ 打包阶段结束
      timings?.begin(STAGE_LABELS.TRANSFER);
      const reader = response.body.getReader();
      const chunks = writable ? null : [];
      let received = appendFromByte;
      let chunkCount = 0;
      let readWaitMs = 0;
      let firstChunkBytes = 0;
      let lastLoggedPct = -1;
      const transferStart = nowMs();
      // 实测速度采样（滑动窗口 500ms）：onPhase 直传，非估算
      let speedWindowBytes = 0;
      let speedWindowStart = performance.now();
      let lastBps = 0;
      /* 进度日志节流：至少间隔 1.5s 才允许再记一条，避免 4MB 步进刷屏。 */
      let lastLogAt = 0;
      const canLogProgress = () => {
        const now = nowMs();
        if (now - lastLogAt < 1500) return false;
        lastLogAt = now;
        return true;
      };
      const fmtSpeed = (bps) => (bps > 0 ? `${(bps / 1048576).toFixed(1)} MB/s` : '—');
      for (;;) {
        // 停滞守卫：只守「两次字节之间的间隔」，不守总时长（见 async-bounds.md）
        const readStart = nowMs();
        const { done, value } = await readStreamChunkBounded(reader, {
          timeoutMs: stallTimeoutMs,
          label: '接收宿主数据包',
        });
        readWaitMs += nowMs() - readStart;
        if (done) break;
        if (!firstChunkBytes) firstChunkBytes = value.length;
        chunkCount += 1;
        if (writable) {
          pendingChunks.push(value);
          pendingBytes += value.length;
          if (pendingBytes >= WRITE_BLOCK) await flushPending();
        } else {
          chunks.push(value);
        }
        received += value.length;
        speedWindowBytes += value.length;
        const now = performance.now();
        const windowMs = now - speedWindowStart;
        const liveBps = windowMs >= 500 ? (speedWindowBytes * 1000) / windowMs : lastBps;
        if (windowMs >= 500) {
          lastBps = liveBps;
          speedWindowBytes = 0;
          speedWindowStart = now;
        }
        if (transferTotal > 0) {
          const pct = Math.round((received / transferTotal) * 100);
          if (pct >= lastLoggedPct + 10 && canLogProgress()) {
            lastLoggedPct = pct;
            logger.info(`数据包传输中: ${pct}% (${(received / 1048576).toFixed(1)} / ${(transferTotal / 1048576).toFixed(1)} MB) · ${fmtSpeed(liveBps)}`);
          }
        } else if (received >= lastLoggedPct + 16777216 && canLogProgress()) {
          // chunked 响应无 Content-Length：按 16MB 步进 + 1.5s 节流汇报
          lastLoggedPct = received - (received % 16777216);
          logger.info(`数据包传输中: 已接收 ${(received / 1048576).toFixed(1)} MB · ${fmtSpeed(liveBps)}`);
        }
        onPhase?.('transferring', received, transferTotal, opfsHandle ? opfsName : undefined, liveBps);
      }
      if (writable) await flushPending();
      const transferMs = nowMs() - transferStart;
      timings?.end(STAGE_LABELS.TRANSFER); // 读完即闭合（两个 return 分支之前）
      if (writable) {
        const closeStart = nowMs();
        await writable.close();
        const closeMs = nowMs() - closeStart;
        const file = await opfsHandle.getFile();
        const mb = file.size / 1048576;
        const throughput = transferMs > 0 ? mb / (transferMs / 1000) : 0;
        logger.info(`传输完成 · ${mb.toFixed(1)} MB · ${fmtMs(transferMs)} · ${throughput.toFixed(1)} MB/s · 块 ${chunkCount}（首块 ${firstChunkBytes}B）· 读等待 ${fmtMs(readWaitMs)} · OPFS写 ${fmtMs(writeMs)}/${writeCalls}块 · close ${fmtMs(closeMs)} · 累计 ${fmtMs(nowMs() - t0)}`);
        const validateStart = nowMs();
        await validateBackupShape(file, platform);
        logger.info(`包形状校验 ${fmtMs(nowMs() - validateStart)}`);
        return { kind: 'opfs', name: opfsName, dir: effectiveOpfsDir, size: file.size, handle: opfsHandle };
      }
      blob = new Blob(chunks, { type: 'application/zip' });
      logger.info(`传输完成(内存) · ${(blob.size / 1048576).toFixed(1)} MB · ${fmtMs(transferMs)} · 块 ${chunkCount} · 累计 ${fmtMs(nowMs() - t0)}`);
    } else {
      // 响应体不可流式：整体读取（无法逐块检测停滞，故只记一段「传输」）
      timings?.end(STAGE_LABELS.HOST_GENERATE);
      timings?.begin(STAGE_LABELS.TRANSFER);
      const transferStart = nowMs();
      blob = await response.blob();
      timings?.end(STAGE_LABELS.TRANSFER);
      if (writable) {
        // 罕见：response.body 不可流式但 OPFS 可用——落盘后统一走句柄路径
        // 续传时确保从断点追加（创建 writable 处已 seek，这里再显式定位兜底，
        // 兼容实现差异）：seek 优先，退化为空写 + {at} 定位，绝不覆盖头部。
        if (appendFromByte > 0) {
          if (typeof writable.seek === 'function') {
            await writable.seek(appendFromByte);
          } else {
            await writable.write(new Uint8Array(0), { at: appendFromByte });
          }
        }
        await writable.write(blob);
        await writable.close();
        const file = await opfsHandle.getFile();
        logger.info(`传输完成(非流式) · ${(file.size / 1048576).toFixed(1)} MB · ${fmtMs(nowMs() - transferStart)}`);
        await validateBackupShape(file, platform);
        return { kind: 'opfs', name: opfsName, dir: effectiveOpfsDir, size: file.size, handle: opfsHandle };
      }
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      // 暂停/中止语义：OPFS 半成品 close 保留（续传判断由调用方决定），不删清单
      if (writable) {
        try { await writable.close(); } catch { /* 已关闭 */ }
      }
      logger.info(`传输被暂停/中止，OPFS 半成品已保留: ${effectiveOpfsDir}/${opfsName}`);
      throw err;
    }
    // 真实错误：半成品清理（内存路径无状态；OPFS 路径删临时文件）
    if (writable) {
      try { await writable.abort(err); } catch { /* 已关闭/中止 */ }
    }
    if (opfsHandle) await opfsTmpCleanup(opfsName, effectiveOpfsDir);
    throw err;
  }

  logger.success(`成功从宿主拉取数据包，大小: ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
  await validateBackupShape(blob, platform);
  return blob;
}

/**
 * PureTavern 数据包导出（原生端点 `POST /api/backups/archive/export`）。
 *
 * 与 ST/Luker 的 `/api/users/backup` 不同：请求体是 `{moduleIds, includeSecrets}`，
 * 响应是 PT 自己的归档 ZIP（由 `src/core/pt-archive.js` 解析）。
 *
 * @param {{moduleIds?: string[], includeSecrets?: boolean}} [options]
 * @param {{onPhase?: (phase: string, received: number, total: number, opfsName?: string, bps?: number) => void, signal?: AbortSignal}} [hooks]
 * @returns {Promise<Blob>}
 */
export async function fetchPtBackup(options = {}, { onPhase, signal } = {}) {
  const startedAt = performance.now();
  logger.info('正在连接宿主 [PT] 获取授权凭证...');
  const token = await getCsrfToken({ signal });
  onPhase?.('host-generating', 0, 0);

  const response = await fetch('/api/backups/archive/export', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-CSRF-Token': token } : {}) },
    body: JSON.stringify({
      moduleIds: Array.isArray(options.moduleIds) ? options.moduleIds : [],
      includeSecrets: Boolean(options.includeSecrets),
    }),
    signal,
  });
  if (!response.ok) throw new Error(`PureTavern 数据归档导出失败 (${response.status})`);
  const total = Number(response.headers.get('Content-Length')) || 0;

  if (typeof response.body?.getReader !== 'function') {
    const whole = await response.blob();
    logger.success(`PT 归档导出完成(非流式) · ${(whole.size / 1048576).toFixed(1)} MB · ${Math.round(performance.now() - startedAt)}ms`);
    onPhase?.('transferring', whole.size, whole.size, undefined, 0);
    return whole;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  let windowBytes = 0;
  let windowStart = performance.now();
  let bps = 0;
  for (;;) {
    const { done, value } = await readStreamChunkBounded(reader, {
      timeoutMs: DOWNLOAD_STALL_TIMEOUT_MS,
      label: '接收 PT 归档',
    });
    if (done) break;
    chunks.push(value);
    received += value.length;
    windowBytes += value.length;
    const now = performance.now();
    if (now - windowStart >= 500) {
      bps = windowBytes / ((now - windowStart) / 1000);
      windowBytes = 0;
      windowStart = now;
    }
    onPhase?.('transferring', received, total, undefined, bps);
  }
  const blob = new Blob(chunks, { type: 'application/zip' });
  logger.success(`PT 归档导出完成 · ${(blob.size / 1048576).toFixed(1)} MB · ${Math.round(performance.now() - startedAt)}ms`);
  onPhase?.('transferring', blob.size, total || blob.size, undefined, bps);
  return blob;
}

/**
 * 读取**当前宿主**的用户清单（目标预检用），并把该次导出作为**保底备份**交回调用方。
 *
 * 这是 `src/core/target-inventory.js` 的宿主执行层：判定与呈现全在纯模块里，本函数只负责
 * 「取一份真清单」这一件事。做法是复用**既有**的全量导出通道：
 *
 *   `fetchHostBackup(platform, null, …)`（`selection=null` ⇒ `FULL_SELECTION`）
 *     → 归一为 `File`（OPFS 路径经 `opfsHandleToFile`）
 *     → `readZipEntryManifest`（**只读中央目录**，不解压、不读数据流）
 *     → `buildTargetManifest`
 *
 * `selection` 必须走全量：`alignInventories` 的判据要求清单里至少有标准根标记（`characters` /
 * `chats` / `settings.json` / `secrets.json`），带过滤的导出会让清单**看似完整实则缺项**
 * （判为 `PARTIAL` ⇒ 降级 `unknown`，`target-inventory.js`）。
 *
 * **静默降级（`L0-11`）**：宿主不支持、请求失败、用户取消、包不可读 —— 一律返回
 * `{ manifest: null, file: null, reason }`，**不抛**，调用方无需分支即可退回既有 `unknown` 行为。
 *
 * @param {object} [options]
 * @param {'st'|'luker'} options.platform 宿主平台码（非插件态传空串亦可，将直接降级）
 * @param {AbortSignal} [options.signal] 取消信号（归一为 `reason:'cancelled'`，同样不抛）
 * @param {function(string, number, number, string=, number=): void} [options.onPhase] 导出阶段回调
 * @param {string} [options.taskId] OPFS 临时文件标识
 * @returns {Promise<{manifest: {paths: string[], count: number, truncated: boolean}|null,
 *                    file: File|Blob|null, reason: string}>}
 */
export async function fetchHostInventory({ platform, signal = null, onPhase = null, taskId = null } = {}) {
  if (!platform) {
    return { manifest: null, file: null, reason: '当前宿主不支持读取用户清单' };
  }
  try {
    const raw = await fetchHostBackup(platform, null, { onPhase, taskId, signal });
    const file = raw && raw.kind === 'opfs' ? await opfsHandleToFile(raw.handle) : raw;
    if (!file) {
      return { manifest: null, file: null, reason: '宿主未返回可读数据包' };
    }
    const entries = await readZipEntryManifest(file);
    const manifest = buildTargetManifest(entries);
    logger.info(`目标预检：读取到宿主清单 ${manifest.count} 条`);
    return { manifest, file, reason: '' };
  } catch (err) {
    const cancelled = err?.name === 'AbortError';
    const reason = cancelled ? 'cancelled' : (err?.message || String(err));
    logger.warn(`目标预检未能读取宿主清单（${reason}），本次按「冲突状态未知」处理`);
    return { manifest: null, file: null, reason };
  }
}

/**
 * 直接调用恢复 API 将目标包恢复/写入到当前酒馆宿主
 * 支持合并写入 (mode: 'merge') 与覆盖写入 (mode: 'overwrite')
 *
 * 有界等待（L1-MR-7）：凭证请求走短超时；响应体读取走 `readJsonBounded`；
 * 上传超时由 `UPLOAD_TIMEOUT_MS` 配置（默认 `0` = 不设硬超时，见 design.md §2.2）。
 * 并发互斥：在途时拒绝第二次调用，避免两个 restore 事务并发写同一用户目录。
 * 取消：内部控制器 + `cancelRestoreInFlight()`；外部 `signal` 亦被合流转发。
 *
 * @param {Blob} zipBlob
 * @param {object} [options]
 * @param {'merge'|'overwrite'} [options.mode='merge'] 恢复模式
 * @param {string} [options.platform='st'] 宿主类型
 * @param {AbortSignal} [options.signal] 外部取消信号（与 `cancelRestoreInFlight()` 等效合流）
 * @param {number} [options.timeoutMs=UPLOAD_TIMEOUT_MS] 上传超时毫秒；`0` 表示不设硬超时
 * @returns {Promise<object>} 宿主持久化的响应体；响应体不可解析时为
 *   `{ success: false, unconfirmed: true, reason }`
 */
export async function restoreToHost(zipBlob, {
  mode = 'merge', platform = 'st', selection = null, signal, timeoutMs = UPLOAD_TIMEOUT_MS,
  layout = '', confirmSameFamily = false,
} = {}) {
  if (restoreInFlight) {
    throw new Error('已有恢复任务正在进行，请等待其完成后再试');
  }
  restoreInFlight = true;
  const controller = new AbortController();
  restoreAbort = controller;
  // 外部 signal 与内部取消控制器合流（手动转发，与 fetch-bounds 同一取舍：环境行为一致优先）
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await restoreToHostInner(zipBlob, {
      mode, platform, selection, signal: controller.signal, timeoutMs, layout, confirmSameFamily,
    });
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    restoreAbort = null;
    restoreInFlight = false;
  }
}

/**
 * ST **分项回灌**入口（PLAN §1.2 契约的接入层）。
 *
 * 与 `restoreToHost()` 的分工是硬的：
 * - `restoreToHost()`：整包 POST 给宿主的原生恢复端点（只有 Luker 有，ST 恒 404）；
 * - `restoreStItemsToHost()`（本函数）：把包解开，逐类目调 ST 的原生**分项**写入端点。
 *   ST 没有整包端点，但它有覆盖 10 类数据的当前用户命名空间内写入端点，
 *   普通用户即可调用（审计 §B2/§C1）。
 *
 * 为什么字节按需读而不是全量解压：ST 备份包动辄数百 MB～GB，一次性把所有条目读成
 * `Uint8Array` 会把页面顶爆（本仓既有的大包内存教训）。这里只读中央目录生成计划，
 * 每条真正执行时再从 zip 里读那一条。
 *
 * 布局隔离：非 ST 摊平族（`st` / `l`）的包**不生成任何写入计划**，由计划层统一进 `skipped`
 * 并给 `unsupported-layout` 原因；本函数不另写一套判据（G-25）。
 *
 * @param {Blob} zipBlob 待回灌的包
 * @param {object} [options]
 * @param {'st'|'l'|string} [options.layout='st'] 包布局（跨族会被整体跳过）
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.onProgress] 进度回调（executor 透传）
 * @param {boolean} [options.includeSecrets=true] 是否回灌密钥明文
 * @param {boolean} [options.includeExtensions=false] 是否输出扩展安装清单
 * @returns {Promise<{ok:boolean, plan:object, report:object}>}
 *   `ok` 仅在「有成功项且零失败」时为 true；全部跳过也算 `ok:false`（不假成功）。
 */
export async function restoreStItemsToHost(zipBlob, {
  layout = 'st',
  signal = null,
  onProgress = null,
  includeSecrets = true,
  includeExtensions = false,
} = {}) {
  if (restoreInFlight) {
    throw new Error('已有恢复任务正在进行，请等待其完成后再试');
  }
  restoreInFlight = true;
  const controller = new AbortController();
  restoreAbort = controller;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let reader = null;
  try {
    const token = await getCsrfToken({ signal: controller.signal }).catch(() => null);
    reader = await zipIo.openReader(zipBlob);

    /* 第一遍：只读中央目录，同时建 `path → entry` 索引。
     *
     * 索引是必需的（不是提前优化）：ST 备份包常含上千条目，若每次取字节都重新
     * `for await (reader.entries())` 找一条，整体退化成 O(n²)——真实包上会从「几秒」
     * 变成「几分钟」，而中央目录本来就已经完整读过了，没有任何理由读第二遍。
     *
     * 注意这里**不取数据**：`entry.read()` 留到执行时按需调用，避免整包驻留内存
     * （大包内存教训见 `zip-io.js` 的 bufferedWriter 事故记录）。 */
    const entryByPath = new Map();
    const entries = [];
    for await (const entry of reader.entries()) {
      entryByPath.set(entry.fileName, entry);
      entries.push({ path: entry.fileName, size: entry.uncompressedSize ?? 0 });
    }

    const plan = buildStRestorePlan(entries, {
      layout,
      includeSecrets: includeSecrets === true,
      includeExtensions: includeExtensions === true,
    });

    if (!plan.ops.length) {
      logger.warn(
        `ST 分项回灌：没有可写入条目（计划 ${plan.counts.planned} 条，跳过 ${plan.counts.skipped} 条）。`,
      );
    }

    // 第二遍：真正执行时按需读那一条的字节（索引命中即读，读不到就如实报 null）。
    const report = await executeStItemRestore(plan, {
      fetchFn: (url, init) => fetch(url, init),
      csrfToken: token || '',
      signal: controller.signal,
      onProgress,
      readEntry: async (path) => {
        const entry = entryByPath.get(path);
        if (!entry) return null;
        const bytes = await entry.read();
        return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      },
    });

    const ok = report.counts.restored > 0 && report.counts.failed === 0;
    if (report.counts.failed > 0) {
      logger.warn(`ST 分项回灌：${report.counts.failed} 条失败（详见报告），其余 ${report.counts.restored} 条已写入。`);
    }
    if (report.counts.restored > 0) {
      logger.success(`ST 分项回灌完成：${report.counts.restored} 条已写入，${report.counts.skipped} 条跳过。`);
    }
    return { ok, plan, report };
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    try { await reader?.close?.(); } catch { /* 关闭失败不影响已写入结果 */ }
    restoreAbort = null;
    restoreInFlight = false;
  }
}

/**
 * ST 分项回灌的能力自述（UI / i18n / Docs 共用同一份真源，D-22）。
 * @returns {Readonly<object>} `ST_ITEM_RESTORE_SUPPORT` 的直接再导出
 */
export function stItemRestoreCapability() {
  return ST_ITEM_RESTORE_SUPPORT;
}
/** 单片上传/组装请求的有界等待（毫秒）；总恢复时长仍由外部 signal 兜底。 */
const RESTORE_CHUNK_TIMEOUT_MS = 300_000;
const RESTORE_ASSEMBLE_TIMEOUT_MS = 600_000;

function abortError(label) {
  const err = new Error(`${label || '请求'}已取消`);
  err.name = 'AbortError';
  return err;
}

function sleepBounded(ms, signal, label = '等待重试') {
  if (!ms) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortError(label));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(abortError(label)); };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function bestEffortCancelUpload(uploadId, headers) {
  if (!uploadId) return;
  try {
    await fetch(`${RESTORE_UPLOAD_BASE}/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE', credentials: 'same-origin', headers,
    });
  } catch { /* 取消是尽力而为 */ }
}

async function restoreHttpError(response, label) {
  let detail = '';
  try {
    detail = (await readJsonBounded(response, { timeoutMs: SHORT_FETCH_TIMEOUT_MS, label: `读取${label}错误` }))?.error || '';
  } catch { /* 非 JSON / 体读取失败 */ }
  return new Error(`${label}失败 (${response.status})${detail ? `: ${detail}` : ''}`);
}

/**
 * Luker 原生 8 MiB 分片恢复。
 *
 * 为什么必须分片：云酒馆走 Cloudflare 代理，单请求体上限 100 MB，整包一次 POST 必失败。
 * 分片端点不存在（旧版 Luker）返回 `{supported:false}`，由调用方回退整包 FormData。
 *
 * @returns {Promise<{supported:false}|{supported:true,result:object}>}
 */
async function tryLukerChunkedRestore(zipBlob, { mode, handle, token, signal, timeoutMs, selection }) {
  const size = Number(zipBlob?.size) || 0;
  if (!size) return { supported: false };
  const headers = token ? { 'X-CSRF-Token': token } : {};
  const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };
  const createSession = async () => {
    const response = await fetchWithTimeout(RESTORE_UPLOAD_BASE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders,
      body: buildUploadSessionBody({ handle, fileName: 'backup.zip', size }),
    }, { timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '初始化分片上传' });
    if (isChunkEndpointMissing(response.status)) return { missing: true };
    if (!response.ok) throw await restoreHttpError(response, '初始化分片上传');
    const data = await readJsonBounded(response, { timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '读取分片上传会话' });
    if (!data?.uploadId) throw new Error('分片上传初始化未返回 uploadId');
    return { uploadId: data.uploadId };
  };

  const first = await createSession();
  if (first.missing) return { supported: false };
  let uploadId = first.uploadId;
  let cursor = 0;
  let uploaded = 0;
  let chunkSize = RESTORE_UPLOAD_CHUNK_SIZE;
  let sessionRestarts = 0;
  let lastLoggedPct = -1;

  try {
    while (cursor < size) {
      let length = Math.min(chunkSize, size - cursor);
      let attempt = 0;
      for (;;) {
        let response = null;
        try {
          response = await fetchWithTimeout(`${RESTORE_UPLOAD_BASE}/${encodeURIComponent(uploadId)}/chunks/${cursor}`, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { ...headers, 'Content-Type': 'application/octet-stream' },
            body: zipBlob.slice(cursor, cursor + length),
          }, { timeoutMs: RESTORE_CHUNK_TIMEOUT_MS, signal, label: `上传分片（offset ${cursor}）` });
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          attempt += 1;
          if (attempt > RESTORE_UPLOAD_MAX_RETRIES) {
            throw new Error(`分片上传失败（offset ${cursor}）：${err?.message || err}`);
          }
          logger.warn(`分片上传中断，重试 ${attempt}/${RESTORE_UPLOAD_MAX_RETRIES}（offset ${cursor}）`);
          await sleepBounded(retryDelayMs(attempt), signal, '等待分片重试');
          continue;
        }

        if (response.status === 413) {
          const next = halveChunkLength(length);
          if (next === null) {
            throw new Error(`服务器拒绝了 ${length} 字节的分片，已无法继续减半；请检查反向代理请求体上限`);
          }
          logger.warn(`分片被 413 拒绝，${length} → ${next} 字节后重试`);
          chunkSize = next;
          length = next;
          attempt = 0;
          continue;
        }

        if (response.status === 404) {
          sessionRestarts += 1;
          if (sessionRestarts > 1) throw new Error('分片上传会话反复丢失，请重试');
          logger.warn('分片上传会话丢失，重新初始化并从 0 开始');
          await bestEffortCancelUpload(uploadId, headers);
          const next = await createSession();
          if (next.missing) throw new Error('分片上传会话丢失，且分片端点突然不可用');
          uploadId = next.uploadId;
          cursor = 0;
          uploaded = 0;
          // 会话重建不重置 chunkSize：保留此前因 413 已减半的分片大小，
          // 否则新会话首片又用 8MiB 必然再次被拒，陷入 413↔404 循环。
          attempt = 0;
          break;
        }

        if (response.ok) {
          cursor += length;
          uploaded += length;
          const pct = Math.floor((uploaded / size) * 100);
          if (pct !== lastLoggedPct && (pct === 100 || pct >= lastLoggedPct + 10)) {
            lastLoggedPct = pct;
            logger.info(`分片上传 ${pct}%（${uploaded} / ${size} 字节）`);
          }
          break;
        }

        if (shouldRetryStatus(response.status)) {
          attempt += 1;
          if (attempt > RESTORE_UPLOAD_MAX_RETRIES) {
            throw await restoreHttpError(response, `上传分片（offset ${cursor}）`);
          }
          await sleepBounded(retryDelayMs(attempt), signal, '等待分片重试');
          continue;
        }
        throw await restoreHttpError(response, `上传分片（offset ${cursor}）`);
      }
    }

    const assembled = await fetchWithTimeout(`${RESTORE_UPLOAD_BASE}/${encodeURIComponent(uploadId)}/finalize`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders,
      body: '{}',
    }, { timeoutMs: RESTORE_ASSEMBLE_TIMEOUT_MS, signal, label: '组装分片' });
    if (!assembled.ok) throw await restoreHttpError(assembled, '组装分片');
    const assembledInfo = await readJsonBounded(assembled, { timeoutMs: RESTORE_ASSEMBLE_TIMEOUT_MS, signal, label: '读取组装结果' });
    // 组装体必须与源包等长：少片/截断时 finalize 仍可能 200，
    // 不校验就会把残缺包写进宿主。size 不符一律抛错阻断恢复。
    const assembledSize = Number(assembledInfo?.size);
    if (assembledSize !== size) {
      throw new Error(`分片组装大小不符：宿主返回 ${assembledSize} 字节，源包 ${size} 字节，已阻断恢复`);
    }

    const restored = await fetchWithTimeout('/api/users/restore-backup', {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders,
      body: buildRestoreBody({ uploadId, handle, mode, selection: (selection && Object.keys(selection).length) ? selection : FULL_SELECTION }),
    }, { timeoutMs: timeoutMs || 0, signal, label: '恢复数据包至宿主' });
    if (!restored.ok) throw await restoreHttpError(restored, '恢复数据包至宿主');
    const result = await readJsonBounded(restored, { timeoutMs: RESTORE_ASSEMBLE_TIMEOUT_MS, signal, label: '读取恢复结果' });
    return { supported: true, result };
  } catch (err) {
    await bestEffortCancelUpload(uploadId, headers);
    throw err;
  }
}

/** 200 不等于「有写入」：如实上报宿主返回的条目计数。 */
function reportRestoreCounts(result) {
  if (typeof result?.restoredCount !== 'number') return;
  if (result.restoredCount === 0 && (result.skippedCount || 0) > 0) {
    result.nothingRestored = true;
    logger.warn(`宿主未写入任何条目：restored ${result.restoredCount} / skipped ${result.skippedCount}`
      + '（请核对包的类目是否被宿主接受）');
  } else {
    logger.info(`宿主恢复条目计数：restored ${result.restoredCount}`
      + `${typeof result.skippedCount === 'number' ? ` / skipped ${result.skippedCount}` : ''}`);
  }
}

/** 检查包内扩展清单，据归一后的状态决定是否自动呼出安装器。 */
async function maybeOpenExtensionInstaller(zipBlob) {
  try {
    // 非 ZIP（测试桩 / 异常体）不进入解析，避免无意义的 zip 异常日志。
    const head = new Uint8Array(await zipBlob.slice(0, 4).arrayBuffer());
    if (!(head[0] === 0x50 && head[1] === 0x4b)) return;
    const reader = await zipIo.openReader(zipBlob);
    try {
      for await (const entry of reader.entries()) {
        const entryName = String(entry.fileName || '').replace(/\\/g, '/');
        if (entryName === '_convert/extensions-manifest.json') {
          const text = new TextDecoder().decode(await entry.read());
          const manifest = JSON.parse(text);
          const entries = normalizeManifestEntries(manifest);
          if (entries.length > 0) {
            const embeddedCount = entries.filter((e) => e.availability === AVAILABILITY.EMBEDDED).length;
            const installableCount = entries.filter((e) => e.availability === AVAILABILITY.INSTALLABLE).length;
            const unavailableCount = entries.filter((e) => e.availability === AVAILABILITY.UNAVAILABLE).length;
            if (installableCount > 0 && extensionManifestSink) {
              logger.info(
                `检测到包内 ${entries.length} 个扩展清单（可在线安装 ${installableCount} 个），已转到扩展管理 → 宿主 → 安装扩展`,
              );
              extensionManifestSink({ entries, embeddedCount, unavailableCount, installableCount });
            } else {
              // 无可在线安装项 / 没有统一入口：不打扰用户，仅如实记录（决策 D-4）
              logger.info(
                `本包含 ${entries.length} 个扩展，其中 ${installableCount} 个可在线安装`
                + `${embeddedCount > 0 ? `（${embeddedCount} 个实体已随恢复写入）` : ''}`
                + `${unavailableCount > 0 ? `，${unavailableCount} 个缺少可用 Git URL` : ''}。`
                + '如需重装，请到扩展管理 → 宿主 → 安装扩展手动开始。',
              );
            }
          }
          break;
        }
      }
    } finally {
      await reader.close();
    }
  } catch (err) {
    logger.warn('检查扩展清单失败 (非阻塞):', err);
  }
}

/**
 * `restoreToHost` 的实现体（互斥标志由外层 `try/finally` 保证复位）。
 *
 * 入口第一道是**布局隔离校验**（2026-12-06 审计 C-1/C-2）：`restoreToHost` 自身此前零校验，
 * 注入式调用可以把 TT 包（`data/` 前缀）直接 POST 给 Luker，服务端解包后目录结构根本对不上，
 * 却会返回 200 ⇒ 用户看到「恢复成功」而数据其实错位。判据统一走 `restore-compat.js`
 * 的 `canRestoreLayout()`（与 UI 门禁、增量包判定同一份真源），不再按平台名二元推导。
 *
 * `layout` 缺省时**不拦**（fail-open 仅限「调用方没提供事实」这一种情况）：既有的端点探测
 * 测试与旧调用方不传布局，若默认拒绝会把既有链路整条打死。一旦调用方给了布局，
 * 便严格按族判定，跨族直接抛错、同族不同宿主需显式确认。
 */
async function restoreToHostInner(zipBlob, { mode, platform, selection, signal, timeoutMs, layout = '', confirmSameFamily = false }) {
  // 布局隔离：跨族（flat ↔ prefixed）与未知布局一律拒绝，**先于任何网络请求**。
  if (layout) {
    const verdict = canRestoreLayout(platform, layout);
    if (!verdict.ok) {
      const err = new Error(
        `包布局 [${layout}] 与宿主 [${platform}] 目录结构不兼容，必须先转换再恢复。`,
      );
      err.code = 'RESTORE_LAYOUT_INCOMPATIBLE';
      err.reasonKey = verdict.reasonKey;
      throw err;
    }
    if (verdict.sameFamily && verdict.hostMatch === false && confirmSameFamily !== true) {
      const err = new Error(
        `包布局 [${layout}] 与宿主 [${platform}] 属同一结构族但宿主不同，需二次确认后才能写入。`,
      );
      err.code = 'RESTORE_SAME_FAMILY_CONFIRM';
      err.reasonKey = SAME_FAMILY_DIFFERENT_HOST_REASON;
      throw err;
    }
  }
  // 已判定本宿主无整包恢复能力（全部候选 404/405）：直接拒绝，不再重复探测，
  // 也不让调用方把「宿主没这个能力」误读成「恢复失败」（R1.6 死按钮规则）。
  if (restoreCapability === 'unsupported') {
    throw restoreUnsupportedError();
  }
  // 中文名刻意避开「增量合并」——该词曾是 J 区一个从不生效的开关名，
  // 与这里的宿主端 merge 语义完全无关。此处语义是「把包并入现有数据」vs「整体覆盖」。
  logger.info(`准备向宿主 [${platform.toUpperCase()}] 恢复写入数据包 (模式: ${mode === 'merge' ? '合并写入' : '覆盖写入'})...`);
  const [token, handle] = await Promise.all([getCsrfToken({ signal }), getHandle({ signal })]);

  // Luker 优先试原生 8 MiB 分片：云酒馆经 Cloudflare 代理，单请求体上限 100 MB，
  // 整包一次 POST 必失败。分片端点不存在（旧版或未实现该协议的宿主）才回退整包 FormData。
  //
  // **ST 不在此列**（2026-12-06 审计实证）：`RESTORE_UPLOAD_BASE` 指向的
  // `/api/users/restore-backup/uploads` 在 ST 1.19.1 全仓 grep 零命中，
  // 把 `st` 放进这个分支只会白跑两次必然 404 的请求，再把 404 噪音误记成宿主异常。
  // 真正对 ST 可用的写入路径是 `restoreStItemsToHost()`（分项回灌），不是分片整包。
  if (platform === 'luker') {
    const chunked = await tryLukerChunkedRestore(zipBlob, { mode, handle, token, signal, timeoutMs, selection });
    if (chunked.supported) {
      restoreCapability = 'available';
      restoreEndpointHit = '/api/users/restore-backup';
      const result = chunked.result || {};
      reportRestoreCounts(result);
      logger.success(`数据包已按 8 MiB 分片恢复至当前用户 (${handle})！模式: ${mode === 'merge' ? '合并写入' : '覆盖写入'}`);
      await maybeOpenExtensionInstaller(zipBlob);
      return result;
    }
    logger.warn(`${platform.toUpperCase()} 分片恢复端点不可用，回退整包上传`);
  }

  const formData = new FormData();
  formData.append('avatar', zipBlob, 'backup.zip');
  formData.append('handle', handle);
  formData.append('mode', mode);
  formData.append('incremental', mode === 'merge' ? 'true' : 'false');
  // **显式传类目选择**：2026-09-25 Dev Luker 对照实验（`research/pw-restore-variants.cjs`）表明
  // 宿主对**缺省** `selection` 也按全量处理（带/不带 selection 均 `restoredCount: 1`），
  // 故这不是「修 bug」而是**把语义显式化**：与宿主自身 UI（Luker `public/scripts/user.js`）
  // 及同类扩展 Atria 的 payload 一致，避免依赖未文档化的缺省行为。
  // 注：包内 `manifest.json` 的 selection **不被宿主解析**（09-01 取证），类目选择只能来自请求。
  formData.append('selection', JSON.stringify((selection && Object.keys(selection).length) ? selection : FULL_SELECTION));

  // 端点按平台候选序解析，仅 404/405 回退（见 postRestoreWithFallback 的硬约束）
  const response = await postRestoreWithFallback(formData, {
    platform, token, signal, timeoutMs,
  });

  if (!response.ok) {
    let detail = '';
    try {
      // 体读取同样要兜底：错误响应体也可能挂起（L1-MR-7）
      const errJson = await readJsonBounded(response, {
        timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '读取恢复错误响应',
      });
      detail = errJson.error ?? '';
    } catch {
      // 忽略非 JSON / 体读取超时
    }
    const err = new Error(`恢复失败 (${response.status})${detail ? `: ${detail}` : ''}`);
    logger.error('恢复数据包至宿主酒馆失败', err);
    throw err;
  }

  // 响应体解析失败**不得**当作成功（审计 R-15：伪成功会让用户误以为数据已恢复）
  let result;
  try {
    result = await readJsonBounded(response, {
      timeoutMs: SHORT_FETCH_TIMEOUT_MS, signal, label: '读取恢复结果',
    });
  } catch (err) {
    // 解析失败与体读取超时/取消都归「未确认」：请求已发出，但结果无从得知
    logger.warn('宿主恢复响应体读取失败，无法确认结果（请求已发出）:', err);
    return { success: false, unconfirmed: true, reason: '响应体不可解析' };
  }
  reportRestoreCounts(result);
  logger.success(`数据包恢复至当前用户 (${handle}) 成功！模式: ${mode === 'merge' ? '合并写入' : '覆盖写入'}`);
  await maybeOpenExtensionInstaller(zipBlob);

  return result;
}

/**
 * 获取目标酒馆宿主当前已安装的扩展列表
 * @returns {Promise<string[]>} 已安装扩展的文件夹名列表
 */
export async function discoverHostExtensions() {
  try {
    const response = await fetch('/api/extensions/discover', { credentials: 'same-origin' });
    if (!response.ok) return [];
    const list = await response.json();
    if (!Array.isArray(list)) return [];
    return list.map((item) => {
      const raw = item?.name || '';
      return raw.startsWith('third-party/') ? raw.slice('third-party/'.length) : raw;
    }).filter(Boolean);
  } catch (err) {
    logger.warn('获取宿主扩展列表失败 (可能在独立环境运行):', err);
    return [];
  }
}

/**
 * 调用宿主 /api/extensions/install 安装单个扩展 (原生自带 depth: 1 浅克隆)
 * @param {object} params
 * @param {string} params.url 扩展 Git 仓库 URL
 * @param {string} [params.branch] 对应分支
 * @param {boolean} [params.replace=false] 是否强制覆盖已有目录
 * @param {boolean} [params.global=false] 是否安装到全局（管理员；宿主对非管理员回 403）
 * @returns {Promise<any>}
 */
export async function installExtensionViaHost({ url, branch, replace = false, global = false }) {
  const token = await getCsrfToken();
  const body = { url, branch, replace, global: !!global };
  const response = await fetch('/api/extensions/install', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': token,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = scrubUrlCredentials(await response.text());
    } catch { /* 忽略 */ }
    /* Luker 的 `extensions.enabled=false` 会统一拦截所有扩展端点（含 /install），
       清单安装在这种模式下不可用；白名单/权限拦截则回 403 但不带 disabled 语义。 */
    if (response.status === 403 && /(disabled|not\s*enabled|feature\s*flag)/i.test(detail)) {
      throw new Error('宿主已禁用扩展（extensions.enabled=false），清单安装不可用；请在宿主 config.yaml 打开扩展后重试');
    }
    if (response.status === 403) {
      throw new Error(`宿主拒绝安装（403，可能被扩展白名单/黑名单或权限拦截）${detail ? `: ${detail}` : ''}`);
    }
    throw new Error(`安装失败 (${response.status})${detail ? `: ${detail}` : ''}`);
  }

  return await response.json().catch(() => ({ success: true }));
}

/**
 * 批量安装（内联扩展管理的执行端）：逐条调用宿主原生 install，单条失败不中断。
 * `branch` / `version` / `ref` 统一作为宿主的 `branch` 参数（分支或标签）。
 * @param {Array<{url:string,branch?:string,version?:string,ref?:string,replace?:boolean}>} entries
 * @param {{onEntry?:Function,onLog?:Function}} [hooks]
 * @returns {Promise<Array<{url:string,branch:string,status:'ok'|'failed',error?:string}>>}
 */
export async function installExtensionBatch(entries, { onEntry, onLog } = {}) {
  const results = [];
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    const url = String(entry?.url || '').trim();
    if (!url) continue;
    /* 空 ref 表示「用仓库默认分支」——不要强行填 main（很多仓库默认是 master）。
       ref 可以是分支、标签或 commit（commit 宿主多半不支持，失败信息会原样回传）。 */
    const branch = String(entry?.branch ?? entry?.ref ?? entry?.version ?? '').trim();
    const isGlobal = entry?.global === true;
    /* 私有仓库只能靠宿主服务端克隆：凭据拼进交给宿主的 URL（内存里拼、日志里抹）。
       界面与返回值一律用**不含凭据**的 url，避免 token 进日志 / 报告文件。 */
    const credential = entry?.credential || null;
    const target = buildAuthedUrl(url, credential);
    onEntry?.({ url, branch, status: 'installing' });
    onLog?.(`[${new Date().toISOString()}] installing ${url} (${branch || 'default branch'})${target.authed ? ' · 已注入凭据' : ''}`);
    try {
      await installExtensionViaHost({ url: target.url, branch, replace: !!entry.replace, global: isGlobal });
      onEntry?.({ url, branch, status: 'ok' });
      onLog?.(`[${new Date().toISOString()}] OK ${url}`);
      results.push({ url, branch, status: 'ok', global: isGlobal });
    } catch (err) {
      const message = scrubUrlCredentials(err?.message || String(err));
      onEntry?.({ url, branch, status: 'failed', error: message });
      onLog?.(`[${new Date().toISOString()}] FAIL ${url}: ${message}`);
      results.push({ url, branch, status: 'failed', error: message, global: isGlobal });
    }
  }
  onLog?.(`[${new Date().toISOString()}] finished: ${results.filter((r) => r.status === 'ok').length} ok / ${results.filter((r) => r.status === 'failed').length} failed`);
  return results;
}

/**
 * 针对目标平台自适应检查宿主是否存在错误的 third-party 嵌套目录
 * 规则：
 * - 若目标/宿主为 PT 或 TT：原生支持 third-party，绝不报错或提示异常
 * - 若目标/宿主为 ST 或 Luker：检查是否存在 local 级 'third-party/third-party' 文件夹
 * @param {string} [targetPlatform='l'] 目标平台类型 ('st' | 'l' | 'tt' | 'pt')
 * @returns {Promise<{ hasAnomaly: boolean, message?: string }>}
 */
export async function checkHostThirdPartyAnomaly(targetPlatform = 'l') {
  if (targetPlatform === 'tt' || targetPlatform === 'pt') {
    return { hasAnomaly: false };
  }
  try {
    const response = await fetch('/api/extensions/discover', { credentials: 'same-origin' });
    if (!response.ok) return { hasAnomaly: false };
    const list = await response.json();
    if (!Array.isArray(list)) return { hasAnomaly: false };
    const foundRogue = list.some(
      (item) => item?.type === 'local' && (item?.name === 'third-party/third-party' || item?.name === 'third-party/'),
    );
    if (foundRogue) {
      return {
        hasAnomaly: true,
        extensionName: 'third-party',
        message: '检测到宿主本地用户目录下存在错误的 third-party 嵌套文件夹 (data/<user>/extensions/third-party/)，会导致其下插件无法被酒馆正常识别。',
      };
    }
  } catch {
    // 独立环境忽略
  }
  return { hasAnomaly: false };
}

/**
 * 调用宿主接口删除指定扩展 (可用于清理错误残留的 third-party 目录)
 * @param {string} extensionName 扩展或目录名
 * @param {boolean} [isGlobal=false] 是否为全局扩展
 * @returns {Promise<boolean>}
 */
export async function deleteExtensionViaHost(extensionName, isGlobal = false) {
  const token = await getCsrfToken();
  const response = await fetch('/api/extensions/delete', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': token,
    },
    body: JSON.stringify({ extensionName, global: isGlobal }),
  });
  return response.ok;
}

/**
 * 调用宿主 `/api/extensions/move`，在「全局（管理员 / 所有用户）」与「当前用户」之间移动扩展。
 *
 * 端点事实（SillyTavern 与 Luker 上游同源，2026-11-11 核对两端 `src/endpoints/extensions.js`）：
 * - body：`{ extensionName, source, destination }`；
 * - `source` / `destination` 取 `global` 或 `local`（宿主把**任何非 global** 当作用户目录）；
 * - **双向移动都要求管理员**，非管理员回 403；
 * - 宿主按目录整体复制后删源，成功返回 204；源不存在 404、目标已存在 409。
 *
 * `extensionName` 必须是 discover 返回的**目录名**（不含 `third-party/` 前缀）：宿主只做 sanitize。
 *
 * @param {string} extensionName 扩展目录名
 * @param {'global'|'local'} source 源作用域
 * @param {'global'|'local'} destination 目标作用域
 * @returns {Promise<{ok:boolean,status:number,reason?:string,error?:string}>}
 */
export async function moveExtensionViaHost(extensionName, source, destination) {
  const name = String(extensionName || '').trim();
  if (!name) return { ok: false, status: 0, reason: 'missing-name' };
  if (source === destination) return { ok: false, status: 0, reason: 'same-scope' };
  let token = '';
  try { token = await getCsrfToken(); } catch { token = ''; }
  try {
    const response = await fetchWithTimeout('/api/extensions/move', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-CSRF-Token': token } : {}),
      },
      body: JSON.stringify({ extensionName: name, source, destination }),
    }, { timeoutMs: 120_000, label: '移动宿主扩展' });
    if (response.ok) return { ok: true, status: response.status };
    let detail = '';
    try { detail = scrubUrlCredentials((await response.text()).slice(0, 300)); } catch { /* 忽略 */ }
    const reason = response.status === 403 ? 'forbidden'
      : response.status === 404 ? 'not-found'
        : response.status === 409 ? 'conflict'
          : `http-${response.status}`;
    return { ok: false, status: response.status, reason, error: detail };
  } catch (err) {
    return { ok: false, status: 0, reason: 'network', error: String(err?.message || err) };
  }
}

/**
 * 调用宿主 `/api/extensions/update`（宿主原生 git 更新，写操作）。
 * `force=false` 时宿主自行判断是否落后；用于「已装扩展列表」的逐条 / 批量更新。
 * @param {string} extensionName
 * @param {boolean} [isGlobal=false]
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function updateExtensionViaHost(extensionName, isGlobal = false) {
  const name = String(extensionName || '').trim();
  if (!name) return { ok: false, error: 'missing extension name' };
  try {
    const token = await getCsrfToken();
    const response = await fetchWithTimeout('/api/extensions/update', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-CSRF-Token': token } : {}),
      },
      body: JSON.stringify({ extensionName: name, global: !!isGlobal, force: false }),
    }, { timeoutMs: 120_000, label: '更新宿主扩展' });
    if (!response.ok) {
      let detail = '';
      try { detail = scrubUrlCredentials(await response.text()); } catch { /* 忽略 */ }
      return {
        ok: false,
        error: `更新失败 (${response.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      };
    }
    /* 宿主成功时返回文本摘要；不解析也不伪造版本号。 */
    return { ok: true };
  } catch (err) {
    return { ok: false, error: scrubUrlCredentials(err?.message || String(err)) };
  }
}

/**
 * 宿主主题色读取（JS 侧 `style.color = '…'` **不接受 `var()`**，必须取真实值）。
 * 读不到（独立态 / Node / 宿主脚本未就绪）时返回回退值。
 *
 * 说明（2026-09-25 用户要求「插件必须按酒馆颜色」）：安装器模态的**表面/文字/强调色**
 * 一律改为 `var(--SmartTheme*, 回退)`（HTML 内联样式与 cssText 均可）；
 * 成功/告警/危险三个**语义色**在宿主未见官方变量记载（L1-MR-5：不凭源码猜 API），
 * 故仍保留字面量并集中在本文件便于将来一处替换。
 * @param {string} name CSS 变量名（如 `--SmartThemeQuoteColor`）
 * @param {string} fallback 回退颜色
 * @returns {string}
 */
function themeVar(name, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  } catch {
    return fallback;
  }
}

/** 宿主强调色（JS 侧赋值用；与 CSS 的 `var(--SmartThemeQuoteColor, …)` 保持一致） */
function themeAccent() {
  return themeVar('--SmartThemeQuoteColor', '#f59e0b');
}

/**
 * 弹出扩展清单安装器现代化面板
 *
 * 只对**可在线安装**条目提供勾选；「包内已含实体」与「无法在线安装」两类仅作只读展示
 * （决策 D-4/D-6，见 `.trellis/tasks/09-23-extension-manifest-git/design.md` §5.3）。
 * @param {Array<any>} extensions 清单条目数组（建议先经 `normalizeManifestEntries` 归一）
 * @param {() => void} [onFinish] 全部安装完毕或用户关闭后的回调
 * @param {object} [options={}] 扩展选项（`targetPlatform` / `embeddedCount` / `unavailableCount`）
 */
export async function renderExtensionInstallerModal(extensions, onFinish, options = {}) {
  if (typeof document === 'undefined') return;

  const existing = document.getElementById('ext-installer-modal');
  if (existing) existing.remove();

  // 1. 获取本地已安装扩展与宿主异常检查
  const targetPlatform = options.targetPlatform || 'l';
  const [installedList, anomaly] = await Promise.all([
    discoverHostExtensions(),
    checkHostThirdPartyAnomaly(targetPlatform),
  ]);
  const installedNames = new Set(installedList);

  // 2. 构造面板内安装器（禁止浮出工作台；找不到面板才回退全屏）
  const panel = document.getElementById('app');
  const installHost = panel || document.body;
  const modalOverlay = document.createElement('div');
  modalOverlay.id = 'ext-installer-modal';
  modalOverlay.style.cssText = `
    position: ${panel ? 'absolute' : 'fixed'}; top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0, 0, 0, 0.75);
    z-index: 10060; display: flex; align-items: center; justify-content: center;
    padding: 20px; font-family: system-ui, -apple-system, sans-serif;
  `;

  // 底色取宿主的面板底色令牌（BlurTint），文字取宿主的文字令牌（BodyColor）。
  // ⚠ 不要用 `--SmartThemeBodyColorInverted`：ST / Luker 里**没有这个变量**
  // （2026-10-15 在 Dev Luker 8003 与 Dev ST 8001 实测均为空值），
  // 旧写法靠回退值在深色主题下侥幸可用，浅色主题下会变成不可见文字。
  const modalBox = document.createElement('div');
  modalBox.style.cssText = `
    background: var(--SmartThemeBlurTintColor, #1e1e2e); color: var(--SmartThemeBodyColor, #f2f4f8); border: 1px solid rgba(255,255,255,0.15);
    border-radius: 12px; width: 100%; max-width: 680px; max-height: 85vh;
    display: flex; flex-direction: column; box-shadow: 0 20px 40px rgba(0,0,0,0.6);
    overflow: hidden;
  `;

  modalBox.innerHTML = `
    <div style="padding: 16px 20px; border-bottom: 1px solid rgba(255,255,255,0.1); display: flex; justify-content: space-between; align-items: center;">
      <div>
        <h3 style="margin: 0; font-size: 1.15rem; color: var(--SmartThemeQuoteColor, #f59e0b); display: flex; align-items: center; gap: 8px;">
          <i class="fa-solid fa-puzzle-piece"></i> 扩展安装器
        </h3>
        <p style="margin: 4px 0 0 0; font-size: 0.85rem; color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 78%, transparent);">
          数据包已恢复。以下扩展将由酒馆以 <strong>depth: 1</strong> 浅克隆在线拉取，保留一键更新能力。
        </p>
        <p style="margin: 2px 0 0 0; font-size: 0.78rem; color: var(--SmartThemeQuoteColor, #f9e2af);">
          <i class="fa-solid fa-circle-info"></i> 在线安装需要<b>网络连通</b>、宿主<b>扩展安装端点可用</b>（部分部署或权限配置会禁用它），
          且<b>扩展仓库可访问</b>（私有仓需手动处理）。
        </p>
      </div>
      <button id="ext-modal-close" style="background: transparent; border: none; color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 78%, transparent); font-size: 1.5rem; cursor: pointer; padding: 4px 8px;">&times;</button>
    </div>

    <div style="padding: 10px 20px; background: rgba(0,0,0,0.2); border-bottom: 1px solid rgba(255,255,255,0.05); display: flex; gap: 12px; align-items: center; font-size: 0.85rem;">
      <button id="ext-select-missing" class="menu_button" style="padding: 4px 10px; font-size: 0.8rem; cursor: pointer;">仅选未安装</button>
      <button id="ext-select-all" class="menu_button" style="padding: 4px 10px; font-size: 0.8rem; cursor: pointer;">全选</button>
      <button id="ext-deselect-all" class="menu_button" style="padding: 4px 10px; font-size: 0.8rem; cursor: pointer;">全不选</button>
      <div style="flex: 1;"></div>
      <label class="checkbox_label flex-container" style="cursor: pointer; color: #f38ba8;">
        <input type="checkbox" id="ext-force-replace" />
        <span>强制覆盖已有扩展</span>
      </label>
    </div>

    ${trustedStaticMarkup(anomaly.hasAnomaly ? `
    <div id="ext-anomaly-banner" style="margin: 12px 20px 0 20px; padding: 10px 14px; background: rgba(243, 139, 168, 0.15); border: 1px solid #f38ba8; border-radius: 6px; font-size: 0.82rem; color: #f38ba8; display: flex; align-items: center; justify-content: space-between; gap: 10px;">
      <div>
        <strong><i class="fa-solid fa-triangle-exclamation"></i> 检测到错误目录残留：</strong> 本地存在旧版/错误的 <code>data/&lt;user&gt;/extensions/third-party/</code> 文件夹，会导致插件识别失效。
      </div>
      <button id="ext-btn-clean-anomaly" class="menu_button" style="padding: 4px 10px; font-size: 0.78rem; background: rgba(243,139,168,0.15); color: #f38ba8; font-weight: bold; border: 1px solid #f38ba8; border-radius: 4px; cursor: pointer; white-space: nowrap;">一键清理残留 third-party</button>
    </div>` : '')}

    <div id="ext-list-container" style="padding: 12px 20px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 8px;">
    </div>

    <div id="ext-progress-bar-container" style="display: none; padding: 12px 20px; background: rgba(0,0,0,0.3); border-top: 1px solid rgba(255,255,255,0.05);">
      <div style="display: flex; justify-content: space-between; font-size: 0.85rem; margin-bottom: 6px;">
        <span id="ext-progress-status" style="color: var(--SmartThemeQuoteColor, #f59e0b);">准备安装...</span>
        <span id="ext-progress-num" style="color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 78%, transparent);">0 / 0</span>
      </div>
      <div style="width: 100%; height: 8px; background: var(--SmartThemeBorderColor, rgba(255,255,255,0.14)); border-radius: 4px; overflow: hidden;">
        <div id="ext-progress-fill" style="width: 0%; height: 100%; background: #a6e3a1; transition: width 0.3s ease;"></div>
      </div>
    </div>

    <div style="padding: 14px 20px; border-top: 1px solid rgba(255,255,255,0.1); display: flex; justify-content: flex-end; gap: 10px; align-items: center;">
      <button id="ext-btn-cancel" class="menu_button" style="padding: 8px 16px; cursor: pointer;">暂不安装</button>
      <button id="ext-btn-start" class="menu_button menu_button_icon" style="padding: 8px 20px; background: var(--SmartThemeQuoteColor, #f59e0b); border: none; color: var(--SmartThemeBodyColor, #14161c); font-weight: bold; cursor: pointer;">
        <i class="fa-solid fa-play"></i> <span>开始安装勾选项</span>
      </button>
      <button id="ext-btn-reload" class="menu_button menu_button_icon" style="display: none; padding: 8px 20px; background: rgba(166,227,161,0.16); border: 1px solid #a6e3a1; color: #a6e3a1; font-weight: bold; cursor: pointer;">
        <i class="fa-solid fa-rotate"></i> <span>刷新酒馆生效</span>
      </button>
    </div>
  `;

  modalOverlay.appendChild(modalBox);
  installHost.appendChild(modalOverlay); // dom-scope:allow 安装器挂在工作台面板内，禁止浮出面板（panel 缺失时才回退 body）

  const listEl = modalBox.querySelector('#ext-list-container');
  const itemsState = [];

  extensions.forEach((ext, idx) => {
    const folder = ext.id || ext.name;
    const isInstalled = installedNames.has(folder);

    // 三类状态（design.md §5.3）：只有 available 的条目可勾选。
    // availability 缺失（旧清单未归一路径）时按「有可用 URL 即可安装」兜底。
    const availability = ext.availability
      || (isInstallableUrl(ext.url) ? AVAILABILITY.INSTALLABLE : AVAILABILITY.UNAVAILABLE);
    const isEmbedded = availability === AVAILABILITY.EMBEDDED;
    const isUnavailable = availability === AVAILABILITY.UNAVAILABLE;
    const selectable = !isEmbedded && !isUnavailable;

    const itemEl = document.createElement('div');
    itemEl.style.cssText = `
      display: flex; align-items: center; gap: 12px; padding: 8px 12px;
      background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.05);
      border-radius: 6px; font-size: 0.88rem;
    `;

    // 安全：本面板的 ext.* 全部来自**数据包内的 JSON 清单**（攻击者可分发），
    // 因此一律走 createElement + textContent，禁止任何 innerHTML 插值。
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.id = `ext-chk-${idx}`;
    chk.checked = selectable && !isInstalled;
    chk.disabled = !selectable;
    chk.style.cursor = selectable ? 'pointer' : 'not-allowed';
    if (!selectable) chk.style.opacity = '0.35';

    const mainCol = document.createElement('div');
    mainCol.style.cssText = 'flex: 1; min-width: 0;';

    const titleRow = document.createElement('div');
    titleRow.style.cssText = 'display: flex; align-items: center; gap: 8px;';

    const nameEl = document.createElement('strong');
    nameEl.style.cssText = 'color: var(--SmartThemeBodyColor, #f2f4f8); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
    nameEl.textContent = ext.displayName || ext.name || folder || '未命名扩展';
    titleRow.appendChild(nameEl);

    const folderEl = document.createElement('span');
    folderEl.style.cssText = 'font-size: 0.75rem; color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 58%, transparent);';
    folderEl.textContent = `(${folder || '未知目录'})`;
    titleRow.appendChild(folderEl);

    const stateEl = document.createElement('span');
    let stateText;
    let stateStyle;
    if (isEmbedded) {
      stateText = '包内已含';
      stateStyle = 'font-size: 0.72rem; padding: 1px 6px; background: rgba(166,227,161,0.2); color: #a6e3a1; border-radius: 4px;';
    } else if (isUnavailable) {
      stateText = '无法在线安装';
      stateStyle = 'font-size: 0.72rem; padding: 1px 6px; background: rgba(243,139,168,0.2); color: #f38ba8; border-radius: 4px;';
    } else if (isInstalled) {
      stateText = '本地已安装';
      stateStyle = 'font-size: 0.72rem; padding: 1px 6px; background: var(--SmartThemeBorderColor, rgba(255,255,255,0.14)); color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 78%, transparent); border-radius: 4px;';
    } else {
      stateText = '待安装';
      stateStyle = 'font-size: 0.72rem; padding: 1px 6px; background: rgba(137,180,250,0.2); color: var(--SmartThemeQuoteColor, #f59e0b); border-radius: 4px;';
    }
    stateEl.style.cssText = stateStyle;
    stateEl.textContent = stateText;
    titleRow.appendChild(stateEl);

    mainCol.appendChild(titleRow);

    const metaRow = document.createElement('div');
    metaRow.style.cssText = 'font-size: 0.78rem; color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 58%, transparent); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';

    // 渲染期校验：非 http(s) 协议（javascript: / data: / vbscript: 等）不输出原值
    const urlEl = document.createElement('span');
    urlEl.textContent = isSafeHttpUrl(ext.url) ? ext.url : '无远程 URL';
    metaRow.appendChild(urlEl);

    if (ext.branch) {
      const branchEl = document.createElement('span');
      branchEl.style.cssText = 'margin-left: 8px; color: #f9e2af;';
      branchEl.textContent = `分支: ${ext.branch}`;
      metaRow.appendChild(branchEl);
    }

    mainCol.appendChild(metaRow);

    // 派生提示（如「清单未记录可用的 Git URL」）：来自包内 JSON，一律 textContent
    if (ext.notes) {
      const noteEl = document.createElement('div');
      noteEl.style.cssText = 'font-size: 0.75rem; color: #f9e2af; margin-top: 2px;';
      noteEl.textContent = ext.notes;
      mainCol.appendChild(noteEl);
    }

    // 仅清单且缺 URL：允许用户就地补一个 http(s) 来源（Git / zip），补上即可勾选安装。
    let manualUrl = null;
    if (isUnavailable) {
      manualUrl = document.createElement('input');
      manualUrl.type = 'text';
      manualUrl.className = 'text_pole ext-manual-url';
      manualUrl.placeholder = t('hostInject.manualUrlPlaceholder');
      manualUrl.autocomplete = 'off';
      manualUrl.style.cssText = 'margin-top: 6px; width: 100%; font-size: 0.8rem;';
      mainCol.appendChild(manualUrl);
    }

    const itemState = {
      ext,
      checkbox: chk,
      statusEl: null,
      isInstalled,
      selectable,
      manualUrl,
      stateEl,
    };
    if (manualUrl) {
      manualUrl.addEventListener('input', () => {
        const ok = isSafeHttpUrl(manualUrl.value.trim());
        itemState.selectable = ok;
        chk.disabled = !ok;
        chk.checked = ok && !isInstalled;
        chk.style.opacity = ok ? '1' : '0.35';
        stateEl.textContent = ok ? '待安装' : '无法在线安装';
        stateEl.style.cssText = ok
          ? 'font-size: 0.72rem; padding: 1px 6px; background: rgba(137,180,250,0.2); color: var(--SmartThemeQuoteColor, #f59e0b); border-radius: 4px;'
          : 'font-size: 0.72rem; padding: 1px 6px; background: rgba(243,139,168,0.2); color: #f38ba8; border-radius: 4px;';
      });
    }

    const itemStatusEl = document.createElement('span');
    itemStatusEl.id = `ext-item-status-${idx}`;
    itemStatusEl.style.cssText = 'font-size: 0.8rem; color: color-mix(in srgb, var(--SmartThemeBodyColor, #f2f4f8) 58%, transparent);';

    itemEl.appendChild(chk);
    itemEl.appendChild(mainCol);
    itemEl.appendChild(itemStatusEl);

    listEl.appendChild(itemEl);
    itemState.statusEl = itemEl.querySelector(`#ext-item-status-${idx}`);
    itemsState.push(itemState);
  });

  // 按钮事件绑定
  const closeBtn = modalBox.querySelector('#ext-modal-close');
  const cancelBtn = modalBox.querySelector('#ext-btn-cancel');
  const startBtn = modalBox.querySelector('#ext-btn-start');
  const reloadBtn = modalBox.querySelector('#ext-btn-reload');
  const forceReplaceChk = modalBox.querySelector('#ext-force-replace');

  const closeModal = () => {
    modalOverlay.remove();
    if (onFinish) onFinish();
  };

  closeBtn.addEventListener('click', closeModal);
  cancelBtn.addEventListener('click', closeModal);
  reloadBtn.addEventListener('click', () => window.location.reload());

  const cleanAnomalyBtn = modalBox.querySelector('#ext-btn-clean-anomaly');
  if (cleanAnomalyBtn) {
    cleanAnomalyBtn.addEventListener('click', async () => {
      cleanAnomalyBtn.disabled = true;
      cleanAnomalyBtn.textContent = t('hostInject.cleaning');
      const ok = await deleteExtensionViaHost('third-party', false);
      const banner = modalBox.querySelector('#ext-anomaly-banner');
      if (banner) {
        if (ok) {
          banner.style.background = 'rgba(166, 227, 161, 0.15)';
          banner.style.borderColor = '#a6e3a1';
          banner.style.color = '#a6e3a1';
          banner.innerHTML = '<i class="fa-solid fa-circle-check"></i> <strong>已成功清理残留 third-party 目录！</strong>';
        } else {
          cleanAnomalyBtn.disabled = false;
          cleanAnomalyBtn.textContent = t('hostInject.retryClean');
        }
      }
    });
  }

  modalBox.querySelector('#ext-select-missing').addEventListener('click', () => {
    itemsState.forEach((item) => {
      if (item.selectable) item.checkbox.checked = !item.isInstalled;
    });
  });

  modalBox.querySelector('#ext-select-all').addEventListener('click', () => {
    itemsState.forEach((item) => {
      if (item.selectable) item.checkbox.checked = true;
    });
  });

  modalBox.querySelector('#ext-deselect-all').addEventListener('click', () => {
    itemsState.forEach((item) => {
      item.checkbox.checked = false;
    });
  });

  startBtn.addEventListener('click', async () => {
    const selected = itemsState.filter((item) => item.checkbox.checked && item.selectable);
    if (selected.length === 0) {
      await alertDialog('请至少勾选一个待安装的扩展');
      return;
    }

    startBtn.disabled = true;
    startBtn.style.opacity = '0.5';
    cancelBtn.disabled = true;
    forceReplaceChk.disabled = true;
    itemsState.forEach((item) => { item.checkbox.disabled = true; });
    const progressContainer = modalBox.querySelector('#ext-progress-bar-container');
    const progressStatus = modalBox.querySelector('#ext-progress-status');
    const progressNum = modalBox.querySelector('#ext-progress-num');
    const progressFill = modalBox.querySelector('#ext-progress-fill');

    progressContainer.style.display = 'block';

    let successCount = 0;
    const failedItems = [];

    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const { ext, statusEl } = item;
      const effectiveUrl = (item.manualUrl && isSafeHttpUrl(item.manualUrl.value.trim()))
        ? item.manualUrl.value.trim()
        : ext.url;
      const progressText = `${i + 1} / ${selected.length}`;
      progressNum.textContent = progressText;
      progressFill.style.width = `${Math.round(((i + 1) / selected.length) * 100)}%`;
      progressStatus.textContent = `正在浅克隆: ${ext.displayName || ext.name} (${effectiveUrl || '无 URL'})...`;
      setStatusContent(statusEl, 'fa-solid fa-spinner fa-spin', '克隆中...', themeAccent());

      try {
        // 与核心层 extension-manifest.js 的 isInstallableUrl 同一规则，避免两套判定分叉
        if (!isInstallableUrl(effectiveUrl)) {
          throw new Error('缺少有效的 Git HTTP(S) URL');
        }
        await installExtensionViaHost({
          url: effectiveUrl,
          branch: ext.branch || 'main',
          replace: forceReplaceChk.checked,
        });
        statusEl.innerHTML = '<i class="fa-solid fa-circle-check" style="color: #a6e3a1;"></i> 已安装';
        statusEl.style.color = '#a6e3a1';
        successCount++;
      } catch (err) {
        setStatusContent(statusEl, 'fa-solid fa-circle-xmark', err.message || '安装失败', '#f38ba8', '#f38ba8');
        failedItems.push(item);
        logger.error(`扩展 ${ext.name} 安装失败:`, err);
      }
    }

    if (failedItems.length > 0) {
      progressStatus.textContent = `安装完成：${successCount} 成功，${failedItems.length} 失败`;
      progressStatus.style.color = '#f9e2af';
      startBtn.disabled = false;
      startBtn.style.opacity = '1';
      startBtn.textContent = `重试失败项 (${failedItems.length})`;
      cancelBtn.disabled = false;
      // 仅保留失败项勾选
      itemsState.forEach((item) => {
        item.checkbox.disabled = false;
        item.checkbox.checked = failedItems.includes(item);
      });
      reloadBtn.style.display = 'inline-block';
    } else {
      setStatusContent(progressStatus, 'fa-solid fa-circle-check', `全部 ${successCount} 个扩展安装成功！`, '#a6e3a1', '#a6e3a1');
      startBtn.style.display = 'none';
      cancelBtn.style.display = 'none';
      reloadBtn.style.display = 'inline-block';
    }
  });
}

/**
 * 兼容旧版命名
 */
export async function restoreToLuker(zipBlob, options = {}) {
  return restoreToHost(zipBlob, { ...options, platform: 'luker' });
}

/**
 * ✅ **已接线（restore delta 分支）**：由 `index.js` 的 `restoreSelectedConfirmed` 在恢复 Luker 增量包时调用。
 *
 * 接线语义：以「基准包 + 本函数合并」得到完整包，再走常规 `restoreToHost` 上传，写入 `mode: 'merge'`。
 * 基准包缺失时由调用方降级为整包直传并 toast 告知；合并类目与同名取舍沿用本函数既有规则
 * （同名取增量包版本，基准独有项保留，增量新增项追加）。
 *
 * 历史背景：此前 J 区的「增量合并」复选框经 2026-09-25 全仓取证确认从不生效，已移除；
 * 本次接线不复活该开关，仅在恢复侧对含 `_delta_manifest.json` 的包按需合并。
 *
 * 对两个 Zip 数据包执行增量合并 (Incremental Archive Merge)
 * 尤其适合 TauriTavern / SillyTavern 数据包的差量累加与历史补丁融合
 * @param {Blob|File|string} baseArchive 基准包 (原有包)
 * @param {Blob|File|string} incomingArchive 增量包 (新数据包)
 * @param {object} [options]
 * @param {(current: number, total: number, filename: string) => void} [options.onProgress]
 * @returns {Promise<{ resultBlob: Blob, updatedCount: number, preservedCount: number, totalCount: number }>}
 */
export async function incrementalMergeArchives(baseArchive, incomingArchive, { onProgress } = {}) {
  logger.info('启动数据包增量合并 (Incremental Archive Merge)...');

  const incomingReader = await zipIo.openReader(incomingArchive);
  const baseReader = await zipIo.openReader(baseArchive);

  // 1. 扫描增量包中所有的文件清单
  const incomingMap = new Map();
  for await (const entry of incomingReader.entries()) {
    incomingMap.set(entry.fileName, entry);
  }

  const writerTarget = new zip.BlobWriter('application/zip');
  const writer = await zipIo.createWriter(writerTarget, { level: 5 });

  let updatedCount = 0;
  let preservedCount = 0;
  const processedIncoming = new Set();

  // 2. 遍历基准包中的每个文件
  for await (const baseEntry of baseReader.entries()) {
    const filename = baseEntry.fileName;
    if (incomingMap.has(filename)) {
      // 冲突项：采用增量包更新版本
      const incEntry = incomingMap.get(filename);
      const incData = await incEntry.read();
      await writer.add(filename, incData);
      processedIncoming.add(filename);
      updatedCount++;
      if (onProgress) onProgress(updatedCount, incomingMap.size, filename);
    } else {
      // 基准包独有项：完整保留
      const baseData = await baseEntry.read();
      await writer.add(filename, baseData);
      preservedCount++;
    }
  }

  // 3. 将增量包中独有的新增文件全部写入
  for (const [filename, incEntry] of incomingMap.entries()) {
    if (!processedIncoming.has(filename)) {
      const incData = await incEntry.read();
      await writer.add(filename, incData);
      updatedCount++;
      if (onProgress) onProgress(updatedCount, incomingMap.size, filename);
    }
  }

  await baseReader.close();
  await incomingReader.close();
  await writer.close();

  const resultBlob = await writerTarget.getData();
  const totalCount = updatedCount + preservedCount;
  logger.success(`数据包增量合并完成: 共计 ${totalCount} 个文件 (保留原有 ${preservedCount} 项，新增/更新 ${updatedCount} 项)`);

  return {
    resultBlob,
    updatedCount,
    preservedCount,
    totalCount,
  };
}

/**
 * 探测增量补丁包：读取 ZIP 内 `_delta_manifest.json` 并返回解析后的清单，非增量包返回 null。
 * 仅解压命中的单一清单条目，其余条目跳过，避免整包解压开销。
 * @param {Blob|File|string} blob 待探测的数据包
 * @returns {Promise<object|null>} 增量清单对象，或 null（非增量包 / 读取失败）
 */
export async function detectDeltaArchive(blob) {
  if (!blob) return null;
  const DELTA_MANIFEST = '_delta_manifest.json';
  let reader = null;
  try {
    reader = await zipIo.openReader(blob);
    for await (const entry of reader.entries()) {
      if (entry.fileName !== DELTA_MANIFEST) {
        entry.skip?.();
        continue;
      }
      const bytes = await entry.read();
      const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
      const manifest = JSON.parse(text);
      return manifest && typeof manifest === 'object' ? manifest : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (reader) { try { await reader.close(); } catch { /* 忽略关闭异常 */ } }
  }
}

/**
 * 递归为容器内的所有 .inline-drawer 绑定展开与折叠交互
 * @param {HTMLElement} root
 */
export function setupDrawerToggles(root) {
  if (!root) return;
  const drawers = (root.matches?.('.inline-drawer') || (typeof root.className === 'string' && root.className.includes('inline-drawer')))
    ? [root, ...(root.querySelectorAll?.('.inline-drawer') || [])]
    : (root.querySelectorAll?.('.inline-drawer') || []);
  drawers.forEach((drawer) => {
    const toggle = drawer.querySelector(':scope > .inline-drawer-toggle');
    const content = drawer.querySelector(':scope > .inline-drawer-content');
    const icon = toggle ? toggle.querySelector('.inline-drawer-icon') : null;
    if (toggle && content && !toggle.dataset.toggleBound) {
      toggle.dataset.toggleBound = 'true';
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const isHidden = content.style.display === 'none' || getComputedStyle(content).display === 'none';
        content.style.display = isHidden ? 'block' : 'none';
        if (icon) {
          icon.classList.toggle('down', !isHidden);
          icon.classList.toggle('up', isHidden);
        }
      });
    }
  });
}

// ===== 宿主 DOM 注入基础设施 =====

/**
 * 共享 MutationObserver：替代每函数独立 setInterval 轮询。
 * 所有注入回调幂等（先查自身产物是否存在），宿主动态渲染/重渲染面板时
 * 由 DOM 变更触发重试（同时覆盖 TT 管理面板重渲染等自愈场景）。
 *
 * 用 Map 以 mount key 去重：同一 mount 被重复调用（HMR/重复初始化）时
 * 覆盖旧回调而非追加，避免同一注入点堆积多个 watcher。
 */
const injectionWatchers = new Map();
let injectionObserver = null;
const INJECT_DEBOUNCE_MS = 200;

function runInjectionWatchers() {
  injectionWatchers.forEach((fn) => {
    try {
      fn();
    } catch { /* 单个注入失败不阻断其余注入 */ }
  });
}

/**
 * 注册一个幂等注入回调：立即尝试一次，之后宿主 DOM 任何变更时去抖重试
 * @param {() => void} injectFn 幂等注入函数（内部自行判断锚点/产物是否存在）
 * @param {string} [key] 去重键（mount 函数名）；缺省用函数自身，重复调用同名 mount 会覆盖
 */
function watchHostDom(injectFn, key = injectFn) {
  if (typeof document === 'undefined') return;
  injectionWatchers.set(key, injectFn);
  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener('DOMContentLoaded', () => injectFn(), { once: true });
  } else {
    injectFn();
  }
  if (injectionObserver || !document.body) return;
  let scheduled = false;
  injectionObserver = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      runInjectionWatchers();
    }, INJECT_DEBOUNCE_MS);
  });
  injectionObserver.observe(document.body, {
    childList: true,
    subtree: true,
    /* 只观察「是否出现注入锚点」相关的类名变化。原先 attributes:true 会监听所有属性
       （含 style、title、aria 与 data 系列），宿主任何一处样式抖动都会唤醒全量 watcher
       并串起一轮 DOM 遍历；限定到 class 可削掉绝大多数无意义回调。 */
    attributes: true,
    attributeFilter: ['class'],
  });
}

/* 单页常驻下不会被调用，供 HMR / 测试 / 未来卸载路径使用：断开宿主 DOM observer 并清空watchers。 */
export function stopHostDomWatch() {
  if (injectionObserver) {
    injectionObserver.disconnect();
    injectionObserver = null;
  }
  injectionWatchers.clear();
}

/**
 * 宿主扩展列表「打开面板」入口注入。
 *
 * 注入主扩展设置抽屉列表（#extensions_settings / #extensions_settings2），
 * 生成标准 extension_container + inline-drawer，内容提供「打开面板」按钮；
 * 点击后打开全屏模态工作台（openConverterModal()）。


 *



 *
 * 宿主在初始化阶段可能会动态构建设置抽屉，故挂载 watchHostDom 确保注入口就绪。


 *
 * @param {() => void} [onOpen] 打开全屏工作台（应为 `openConverterModal`）
 */
/**
 * 收起宿主的扩展设置浮层（工作台是全屏模态，宿主弹层层级比它高，会盖住工作台）。
 *
 * 2026-10-27 实测（TT 827×691）：点扩展行「打开」后，宿主的扩展设置抽屉/弹层仍在最上层，
 * 工作台看得见但点不到；必须关掉它。只关**包含本插件入口**的那一层，不动其它弹窗。
 */
export function closeHostExtensionSurface() {
  if (typeof document === 'undefined') return;
  /* 兼容新后缀注入（-1 / -2）：两个设置区各自一份，取第一个仍挂在文档里的。 */
  const anchor = document.getElementById('st-pack-transfer-open-btn')
    || document.getElementById('st-pack-transfer-open-btn-1')
    || document.getElementById('st-pack-transfer-open-btn-2');

  // 1) 内联抽屉（ST/Luker/TT 的 #extensions-settings-button）：只在确实展开时点一下切换
  const hostDrawer = document.getElementById('extensions-settings-button');
  if (hostDrawer) {
    const content = hostDrawer.querySelector('.drawer-content');
    const visible = content
      && getComputedStyle(content).display !== 'none'
      && content.getBoundingClientRect().height > 0;
    if (visible) {
      const toggle = hostDrawer.querySelector('.drawer-toggle')
        || hostDrawer.querySelector(':scope > .inline-drawer-header');
      try { toggle?.click(); } catch { /* 宿主结构差异 */ }
    }
  }

  // 2) 所有打开的宿主弹层：点「打开面板」时它们都是扩展设置/更新提示，必须让位给全屏工作台。
  //    实测 TT 会额外弹一个「扩展更新」popup，不认 #extensions_settings，光按内容判断关不掉。
  for (const surface of document.querySelectorAll('dialog[open], .popup[open]')) {
    try { surface.close?.(); } catch { /* 非 dialog */ }
    surface.removeAttribute('open');
    surface.style.display = 'none';
  }

  // 3) 宿主遮罩
  document.querySelectorAll('.popup_background').forEach((bg) => { bg.style.display = 'none'; });
}

export function mountExtensionRowButton(onOpen) {
  if (typeof document === 'undefined') return;

  const addBtn = () => {
    const targets = [
      document.getElementById('extensions_settings'),
      document.getElementById('extensions_settings2'),
    ].filter(Boolean);
    targets.forEach((target) => {
      // 幂等：按**当前锚点**局部判重，两个设置抽屉（extensions_settings /
      // extensions_settings2）各自注入一份。全局 getElementById 只作兜底——
      // 仅当已注入的容器确实位于本 target 内才跳过，避免第一个抽屉的存在
      // 挡住第二个抽屉的注入（宿主两者并存时的回归）。
      const localInjected = target.querySelector('[data-st-pack-transfer-injected="1"]');
      const globalContainer = document.getElementById('st-pack-transfer-container');
      if (localInjected || (globalContainer && target.contains(globalContainer))) return;

      /* 两个设置区同时存在时，写死的同名 id 会在同一文档里重复出现（`getElementById`
         只会命中第一个，第二个抽屉的按钮再也拿不到引用）。做法：extensions_settings
         保留原 id（单区时与既有契约/单测一致），extensions_settings2 用 `-2` 后缀。 */
      const suffix = target.id === 'extensions_settings2' ? '2' : '';
      const container = document.createElement('div');
      container.id = suffix ? `st-pack-transfer-container-${suffix}` : 'st-pack-transfer-container';
      container.className = 'extension_container';
      container.dataset.stPackTransferInjected = '1';

      const drawer = document.createElement('div');
      drawer.className = 'inline-drawer';
      drawer.dataset.stPackTransferInjected = '1';

      const toggle = document.createElement('div');
      toggle.className = 'inline-drawer-toggle inline-drawer-header';
      const title = document.createElement('b');
      title.textContent = t('hostInject.title');
      const icon = document.createElement('div');
      icon.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
      toggle.appendChild(title);
      toggle.appendChild(icon);

      const content = document.createElement('div');
      content.className = 'inline-drawer-content';
      const openBtn = makeHostButton({
        id: suffix ? `st-pack-transfer-open-btn-${suffix}` : 'st-pack-transfer-open-btn',
        icon: 'fa-up-right-and-down-left-from-center',
        label: t('hostInject.openPanel'),
        title: t('hostInject.openPanelTitle'),
        onClick: () => {
          if (typeof onOpen === 'function') onOpen();
        },
      });
      content.appendChild(openBtn);

      drawer.appendChild(toggle);
      drawer.appendChild(content);
      container.appendChild(drawer);
      target.appendChild(container);
      setupDrawerToggles(container);
    });
  };

  watchHostDom(addBtn, 'mountExtensionRowButton');
}

/**
 * 宿主注入按钮工厂（R7.3 按钮复用）。
 *
 * 收敛两处 `menu_button menu_button_icon` 形态的注入按钮构造：
 * 宿主原生类、`dataset.stZipInjected` 幂等标记、`<i>` 图标 + `<span>` 文案结构，
 * 以及 `preventDefault/stopPropagation` 包裹（避免触达宿主原生锚点的默认行为）。
 *
 * 工作台的固定动作按钮是**声明式模板标记**（单一模板源 R8），
 * 改由 JS 生成会与 R8 冲突，故不经本工厂。
 *
 * @param {{ id: string, icon: string, label?: string, title?: string, onClick?: () => void }} spec
 * @returns {HTMLElement} 已挂好点击处理的按钮节点
 */
function makeHostButton({ id, icon, label, title, onClick, className }) {
  const btn = document.createElement('div');
  btn.id = id;
  btn.dataset.stZipInjected = '1';
  // 默认复用宿主原生 menu_button 样式；2.9+ 账户窗口传 `dw-btn` 以贴合新 UI。
  btn.className = className || 'menu_button menu_button_icon';
  if (title) btn.title = title;
  const iconEl = document.createElement('i');
  iconEl.className = `fa-fw fa-solid ${icon}`;
  btn.appendChild(iconEl);
  if (label) {
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    btn.appendChild(labelEl);
  }
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (typeof onClick === 'function') onClick();
  });
  return btn;
}

/**
 * 有界等待某个条件成立（L1-MR-7：任何 await 都必须能 settle）。
 * @param {() => any} probe 返回真值即视为成立
 * @param {number} [timeoutMs]
 * @returns {Promise<any>} 成立时返回 probe 的值，超时返回 null
 */
function waitForCondition(probe, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      let value = null;
      try { value = probe(); } catch { value = null; }
      if (value) { resolve(value); return; }
      if (Date.now() >= deadline) { resolve(null); return; }
      setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * 打开宿主的**原生**备份界面（类目勾选在那里进行）。
 *
 * 四宿主落点（用户 2026-11-04 指定）：
 *  - ST / TT：账户面板「Account Actions → Download Backup」= `.userBackupButton`，只需打开账户面板；
 *  - Luker：除 `.userBackupButton` 外还需点它打开「Backup & Restore」弹层，类目复选框在弹层里；
 *  - PureTavern：一方扩展「PureTavern 数据管理」的 `<dialog>`，里面就是原生的模块勾选与「导出 ZIP」。
 *
 * @param {'st'|'luker'|'tt'|'pt'|string} platform
 * @returns {Promise<boolean>} 是否已把原生界面打开到可操作状态
 */
export async function openNativeBackupUi(platform) {
  if (typeof document === 'undefined') return false;

  // TauriTavern：**没有**账户面板入口，原生界面是扩展列表里的「Data Migration」
  // （`src/scripts/extensions/data-migration/settings.html`）。
  if (platform === 'tt') {
    if (!document.getElementById('data_migration_settings')) {
      document.getElementById('extensions-settings-button')?.click();
    }
    const block = await waitForCondition(() => document.getElementById('data_migration_settings'), 3000);
    if (!block) return false;
    const nativeExport = document.getElementById('data_migration_export_button');
    if (!nativeExport || nativeExport.offsetParent === null) {
      block.querySelector('.inline-drawer-toggle')?.click();
    }
    const btn = await waitForCondition(() => {
      const el = document.getElementById('data_migration_export_button');
      return el && el.offsetParent !== null ? el : null;
    }, 2000);
    return Boolean(btn);
  }

  // PureTavern：原生入口是一方扩展「PureTavern 数据管理」
  // （`scripts/extensions/pure-tavern-data-management`，挂 `#extensions_settings2`）。
  // 点它的「打开数据管理」按钮 → 弹出 `<dialog id="pure-tavern-data-management-dialog">`。
  if (platform === 'pt') {
    const entry = document.querySelector('#pure-tavern-data-management-entry');
    if (!entry) return false;
    const opener = entry.querySelector('button');
    if (!opener) return false;
    const dialog = document.getElementById('pure-tavern-data-management-dialog');
    if (!dialog?.open) opener.click();
    const opened = await waitForCondition(() => {
      const el = document.getElementById('pure-tavern-data-management-dialog');
      return el?.open ? el : null;
    }, 4000);
    return Boolean(opened);
  }

  // Luker 2.9+：账户 = 自绘窗口，备份页主按钮是 `[data-act="backup-go"]`；
  // 旧版 `.userBackupButton` 已不存在（2026-11-09 源码取证）。
  if (platform === 'luker') {
    const opened = await openHostAccountWindow({ tab: 'backup', platform });
    if (opened.ok) {
      const backupBtn = await waitForCondition(
        () => document.querySelector('[data-act="backup-go"]'),
        3000,
      );
      if (backupBtn) return true;
    }
  }

  if (!document.querySelector('.userBackupButton')) {
    const accountBtn = document.getElementById('account_button');
    if (!accountBtn) return false;
    accountBtn.click();
  }
  const anchor = await waitForCondition(() => document.querySelector('.userBackupButton'), 3000);
  if (!anchor) return false;

  if (platform === 'luker') {
    // 只认「含原生 ZIP 下载按钮」的管理器弹层：日志查看器同样挂 .userBackupManager
    // （2026-11-08 实测，Real/Dev 的 user.js 均如此），不加限定会把日志弹层当成
    // 已打开的备份弹层而漏点打开动作。
    const MANAGER = '.userBackupManager:has(.backupDownloadButton)';
    if (!document.querySelector(MANAGER)) anchor.click();
    const row = await waitForCondition(
      () => document.querySelector(`${MANAGER} .backupActionRow`),
      3000,
    );
    return Boolean(row);
  }
  return true;
}

/**
 * 读取原生备份界面当前的类目勾选（只读，不写回宿主，用户的选择记忆不受影响）。
 * @returns {Record<string, boolean>|null} 原生界面未打开时返回 null
 */
export function readNativeBackupSelection() {
  if (typeof document === 'undefined') return null;
  // 旧版（≤2.8）：备份管理器弹层里的复选框。
  const boxes = document.querySelectorAll('.userBackupManager input[name="backupCategory"]');
  if (boxes.length) {
    const selection = {};
    boxes.forEach((box) => { selection[box.value] = Boolean(box.checked); });
    return selection;
  }
  // 2.9+：账户窗口备份页的类目芯片；选中态是 `.on`，不是 checkbox。
  const chips = document.querySelectorAll('button.dw-chip[data-act="bcat"][data-id]');
  if (!chips.length) return null;
  const selection = {};
  chips.forEach((chip) => { selection[chip.dataset.id] = chip.classList.contains('on'); });
  return selection;
}

/**
 * 读取 PureTavern 原生数据管理面板的导出选项（只读，不写回）。
 * 模块复选框是 `#ptdm-modules input[data-module]`，敏感模块带 `data-sensitive`。
 * @returns {{moduleIds: string[], includeSecrets: boolean}|null} 面板未打开时返回 null
 */
export function readPtExportOptions() {
  if (typeof document === 'undefined') return null;
  const boxes = document.querySelectorAll('#ptdm-modules input[data-module]');
  if (!boxes.length) return null;
  const checked = Array.from(boxes).filter((box) => box.checked);
  return {
    moduleIds: checked.map((box) => box.dataset.module).filter(Boolean),
    includeSecrets: checked.some((box) => box.dataset.sensitive !== undefined),
  };
}

/**
 * 宿主原生导出触发器的显式声明表（禁止按平台名推导）。
 * 供 `watchNativeExportStart` 的**点击**监视用：点击瞬间按钮还没有忙态标记，
 * 所以这里挂「触发器本体」；与 `NATIVE_BUSY_PROBES`（状态探针）刻意分开。
 */
const NATIVE_EXPORT_TRIGGERS = Object.freeze({
  st: ['.userBackupButton'],
  luker: ['.userBackupButton', '.userBackupManager .backupActionRow', '[data-act="backup-go"]'],
  tt: ['#data_migration_export_button'],
  pt: ['#ptdm-export'],
});

/**
 * 原生导出「在途」状态探针（`isNativeExportBusy` 专用）。
 *
 * 只认**确凿的在途标记**，不得把「弹层开着 / 空闲态」当忙态（2026-11-08 实测回归）：
 * Real Luker 的账户面板 `.userBackupButton` 在备份弹层打开期间恒带 `disabled` 类
 * （user.js：点击 addClass('disabled') → 弹层 promise resolve 后才 removeClass），
 * 管理器里恢复/复制按钮空闲时也带 `disabled` 类（未选文件/未生成链接）。
 * 唯一可靠的在途信号是 `.backupDownloadButton.disabled`：
 * `setActionBusy` 仅在备份/恢复进行中给它加类，结束必摘。
 */
const NATIVE_BUSY_PROBES = Object.freeze({
  st: [{ sel: '.userBackupManager .backupDownloadButton.disabled', stateEncoded: true }],
  // 2.9+ 的唯一在途标记是按钮上的 `.busy`（`b.running ? ' busy'`）；
  // 空闲时按钮也可能带 `disabled`（未选类目），故不能用属性判据。
  luker: [
    { sel: '[data-act="backup-go"].busy', stateEncoded: true },
    { sel: '.userBackupManager .backupDownloadButton.disabled', stateEncoded: true },
  ],
  tt: [{ sel: '#data_migration_export_button', stateEncoded: false }],
  pt: [{ sel: '#ptdm-export', stateEncoded: false }],
});

function nativeTriggerEls(platform) {
  const selectors = NATIVE_EXPORT_TRIGGERS[platform];
  if (!Array.isArray(selectors)) return [];
  return selectors.flatMap((sel) => Array.from(document.querySelectorAll(sel)));
}

/** 本项目注入按钮的幂等标记：捕捉式点击监听必须排除它们，否则自己点自己会被当成宿主导出。 */
const OWN_INJECTED_SELECTOR = '[data-st-zip-injected="1"]';

/** 元素当前是否真实可见（宿主已关闭但未移除的残留弹层一律视为不可见）。桩环境缺 API 时放行。 */
function isElementVisible(el) {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility();
  if (el.offsetParent !== null) return true;
  return (el.getClientRects?.().length ?? 1) > 0;
}

/**
 * 宿主原生导出是否在途。
 *
 * 判据见 `NATIVE_BUSY_PROBES`：st/luker 的探针选择器已内嵌在途标记
 * （`.backupDownloadButton.disabled`，命中即在途）；tt/pt 探针是触发器本体，
 * 需再核对 `disabled` 属性 / `aria-busy` / `data-busy`。
 *
 * **不按裸 className 判忙**：宿主把 `disabled` 类当「弹层开着 / 空闲未选」用
 * （2026-11-08 Real Luker 实测），按类名判忙会把空闲态误判成在途，
 * 导致「从宿主拉取」永远被取消。不可见的残留弹层一律放行（fail-open）。
 * @param {'st'|'luker'|'tt'|'pt'|string} platform
 * @returns {boolean}
 */
export function isNativeExportBusy(platform) {
  if (typeof document === 'undefined') return false;
  const probes = NATIVE_BUSY_PROBES[platform];
  if (!Array.isArray(probes)) return false;
  return probes.some(({ sel, stateEncoded }) => Array.from(document.querySelectorAll(sel)).some((el) => {
    if (!el) return false;
    if (el.closest?.(OWN_INJECTED_SELECTOR)) return false; // 自己的按钮绝不自证忙
    if (!isElementVisible(el)) return false; // 已关闭未移除的残留弹层不判忙
    if (stateEncoded) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute('aria-busy') === 'true') return true;
    if (el.dataset?.busy === 'true') return true;
    return false;
  }));
}

/**
 * 关闭承载「从宿主拉取」按钮的原生界面（只关这一层，不波及其它弹窗）。
 * 必须在读取原生勾选之后调用。
 * @param {'st'|'luker'|'tt'|'pt'|string} platform
 */
export function closeNativeBackupUi(platform) {
  if (typeof document === 'undefined') return;

  if (platform === 'pt') {
    const dialog = document.getElementById('pure-tavern-data-management-dialog');
    try { dialog?.close?.(); } catch { /* 非 dialog */ }
    return;
  }

  if (platform === 'tt') {
    const block = document.getElementById('data_migration_settings');
    const content = block?.querySelector('.inline-drawer-content');
    const visible = content
      && getComputedStyle(content).display !== 'none'
      && content.getBoundingClientRect().height > 0;
    if (visible) {
      const toggle = block.querySelector('.inline-drawer-toggle')
        || block.querySelector(':scope > .inline-drawer-header');
      try { toggle?.click(); } catch { /* 宿主结构差异 */ }
    }
    return;
  }

  const anchor = document.getElementById('st-pack-transfer-luker-manager-btn')
    || document.getElementById('st-pack-transfer-native-btn');

  // Luker 2.9+：账户窗口是自绘 dialog.dw-layer，关闭走宿主自己的 close 动作
  // （宿主内部还会处理「长任务在跑」的确认；不要裸 remove）。
  // 判定必须校验 className：测试/异常桩的 closest 可能不按选择器过滤。
  const dwLayer = anchor?.closest?.('dialog.dw-layer');
  const isDwLayer = !!dwLayer
    && (dwLayer.classList?.contains?.('dw-layer') === true
      || /(^|\s)dw-layer(\s|$)/.test(String(dwLayer.className || '')));
  if (isDwLayer) {
    const closeBtn = dwLayer.querySelector('.dw-ibtn.is-close[data-act="close"]')
      || dwLayer.querySelector('[data-act="close"]');
    try { closeBtn?.click(); } catch { /* 窗口结构差异 */ }
    return;
  }

  // ≤2.8：「从宿主拉取」按钮在管理器弹层里，优先关它（账户弹层只是入口层）。
  const surface = anchor?.closest('dialog[open], .popup[open]');
  if (surface) {
    // 必须走宿主自己的完成链路（Popup：点 [data-result] 控件 → complete() → 动画后
    // dlg.close()+dlg.remove()+resolver）。**裸 dialog.close() 不行**：它只触发 Popup 的
    // closeListener 守卫、不走 complete()，宿主 promise 永久挂起 → 账户面板打开器的
    // disabled 类永不摘除（忙态误判源）、弹层 DOM 永不清理（残留 id 挡住再注入）。
    // 2026-11-08 实测回归（Real Luker）：两个症状同出此根。
    const control = typeof surface.querySelector === 'function'
      ? surface.querySelector('[data-result]')
      : null;
    if (control) {
      try { control.click(); } catch { /* 完成控件失效 → 裸关兜底 */ }
    } else if (typeof surface.close === 'function') {
      try { surface.close(); } catch { /* 非 dialog */ }
    } else {
      surface.removeAttribute('open');
      surface.style.display = 'none';
    }
  }
}

const nativeExportStartHandlers = new Set();
let nativeExportWatchBound = false;

/**
 * 捕捉式监听宿主原生导出触发器的点击，用于「插件在途拉取让路」。
 * 只注册一次；返回取消订阅函数。
 * @param {(platform: string) => void} handler
 * @returns {() => void}
 */
export function watchNativeExportStart(handler) {
  if (typeof document === 'undefined' || typeof handler !== 'function') return () => {};
  nativeExportStartHandlers.add(handler);
  if (!nativeExportWatchBound) {
    nativeExportWatchBound = true;
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (target?.closest?.(OWN_INJECTED_SELECTOR)) return;
      for (const platform of Object.keys(NATIVE_EXPORT_TRIGGERS)) {
        const selectors = NATIVE_EXPORT_TRIGGERS[platform];
        if (selectors.some((sel) => target?.closest?.(sel))) {
          nativeExportStartHandlers.forEach((fn) => {
            try { fn(platform); } catch { /* 单个订阅者失败不影响其它 */ }
          });
          return;
        }
      }
    }, true);
  }
  return () => nativeExportStartHandlers.delete(handler);
}

/**
 * 用宿主原生提示弹层告知结果（ST/TT/Luker 均带 toastr）。
 * @param {string} message
 * @returns {boolean} 宿主没有原生 toast 时返回 false
 */
export function hostToast(message) {
  const toast = globalThis.toastr;
  if (toast && typeof toast.success === 'function') {
    toast.success(message);
    return true;
  }
  return false;
}

/**
 * 原生"用户数据备份/导出"UI 多锚点注入：在所有 .userBackupButton 旁追加
 * 转换器入口按钮。四个宿主（ST/Luker/TauriTavern/PureTavern）的
 * templates/userProfile.html（账号弹层）与 templates/admin.html（管理面板，
 * 每用户行一个）均渲染该锚点，与扩展设置抽屉共存。
 *
 * **锚点是「按需渲染」的，初始 DOM 里根本不存在**（2026-09-25 真机取证，Dev Luker 8003）：
 *   · 初始页面查询 `.userBackupButton` → **0 个**，本函数自然什么都不做；
 *   · 用户点开账号弹层后才出现 1 个 → `watchHostDom` 捕获该变更并注入。
 *   · Luker 的入口 id 是 **`#account_button`**（`user.js:3469` → `openUserProfile()`）；
 *     ST 侧用另一套 id。**排查「注入没生效」时不要只查初始 DOM，必须先把宿主面板打开**——
 *     本仓 2026-09-25 曾因只点错入口 id（`#user-settings-button` 等）而误判为回归。
 *
 * @param {() => void} [onPull] 点击后按原生勾选执行拉取
 */
export function mountNativeBackupButton(onPull) {
  if (typeof document === 'undefined') return;
  const BTN_ID = 'st-pack-transfer-native-btn';

  const addBtn = () => {
    // 多锚点：账号弹层（userProfile）与管理面板（admin，每用户行一个）都有 .userBackupButton
    document.querySelectorAll('.userBackupButton').forEach((anchor, i) => {
      if (!anchor.parentElement) return;
      // 幂等：按**本锚点的兄弟位**判重（局部），不用全局 getElementById——
      // 多个锚点共存时全局唯一 id 会挡住其余锚点的注入。
      if (anchor.nextElementSibling?.dataset?.stZipInjected === '1') return;

      // 多锚点按钮 id 唯一化（BTN_ID-0 / -1 …），避免重复 id 破坏 DOM 语义。
      const anchorBtnId = `${BTN_ID}-${i}`;
      /* 与原生按钮形态对齐（「形态失配」的真实表现）：
         管理面板每用户行的原生 `.userBackupButton` 是**纯图标、无 `<span>` 文案**；
         账号弹层里的有 `<span>`。给纯图标锚点加文案会多出一截、把行撑歪。
         判据用锚点内部是否有 `<span>`（真实结构），而不是 textContent——
         图标字体节点的 textContent 在部分宿主里为空，会让账号弹层也误判成纯图标。 */
      const anchorHasText = Boolean(anchor.querySelector?.('span'));
      const pullBtn = makeHostButton({
        id: anchorBtnId,
        icon: 'fa-right-left',
        label: anchorHasText ? '从宿主拉取' : '',
        title: t('hostInject.pullTitleNative'),
        onClick: () => {
          if (typeof onPull === 'function') onPull();
        },
      });
      anchor.parentElement.insertBefore(pullBtn, anchor.nextSibling);
    });
  };

  watchHostDom(addBtn, 'mountNativeBackupButton');
}

/**
 * Luker "Backup & Restore" 管理器弹层注入：templates/userBackupManager.html
 * 由 openBackupManager 动态渲染（callGenericPopup），在动作按钮行
 * (.backupActionRow，含原生 ZIP 下载按钮) 前插入转换器入口。
 * 仅 Luker 存在该锚点，其余宿主自然无操作。
 *
 * **渲染链路与落点（2026-09-25 真机取证，Dev Luker 8003）**：
 *   账号弹层里的**原生** `.userBackupButton` 被点击 → `user.js:1136 openBackupManager()`
 *   渲染本弹层。故本锚点**必须先把账号弹层打开再点原生备份按钮**才会出现。
 *   `.backupActionRow` 实测有 **5 行**，但只有 **index 0** 含原生 ZIP 下载按钮
 *   （其余为「选择 ZIP 恢复」「局域网同步」「创建迁移链接」「从链接迁移」），
 *   因此 `querySelector('.userBackupManager .backupActionRow')`（取首个）**正是预期落点**，
 *   真机确认注入按钮即 row 0 的第一个子节点。
 *
 * @param {() => void} [onPull] 点击后按原生勾选执行拉取
 */
export function mountLukerBackupManagerButton(onPull) {
  if (typeof document === 'undefined') return;
  const BTN_ID = 'st-pack-transfer-luker-manager-btn';

  const addBtn = () => {
    // Luker 2.9+：账户窗口 → Backup 页，动作区 `.dw-foot`，主按钮 `[data-act="backup-go"]`。
    const foot = Array.from(document.querySelectorAll('.dw-foot'))
      .filter((el) => el.querySelector?.('[data-act="backup-go"]') && isElementVisible(el))[0];
    if (foot) {
      if (foot.querySelector('#' + BTN_ID)) return;
      const stale = document.getElementById(BTN_ID);
      if (stale) stale.remove();
      const btn = makeHostButton({
        id: BTN_ID,
        icon: 'fa-right-left',
        label: t('hostInject.pull'),
        title: t('hostInject.pullTitleUpper'),
        className: 'dw-btn big',
        onClick: () => {
          if (typeof onPull === 'function') onPull();
        },
      });
      foot.insertBefore(btn, foot.firstElementChild);
      return;
    }

    // ≤2.8：备份管理器弹层里的动作行。只认含原生 ZIP 下载按钮的行——日志查看器弹层
    // 同样用 .userBackupManager + .backupActionRow（2026-11-08 实测），**绝不回退**到
    // 「取首个动作行」：那会把「从宿主拉取」注进日志查看器（2026-11-11 用户实测）。
    const rows = Array.from(document.querySelectorAll('.userBackupManager .backupActionRow'))
      .filter((el) => el.querySelector?.('.backupDownloadButton') && isElementVisible(el));
    const row = rows[0];
    const stale = document.getElementById(BTN_ID);
    if (!row) {
      // 页面已切到日志/其它弹层：把可能残留的旧入口一并清掉。
      if (stale && typeof stale.remove === 'function') stale.remove();
      return;
    }

    // 幂等 + 自愈：按钮已在**当前**动作行里才跳过；残留在旧弹层里的同名按钮挪到当前行
    // （全局 getElementById 命中残留弹层会挡住新弹层的注入——2026-11-08 实测回归）。
    const existing = document.getElementById(BTN_ID);
    if (existing) {
      if (typeof row.contains === 'function' && row.contains(existing)) return;
      if (typeof existing.remove === 'function') existing.remove();
    }

    const btn = makeHostButton({
      id: BTN_ID,
      icon: 'fa-right-left',
      label: t('hostInject.pull'),
      title: t('hostInject.pullTitleUpper'),
      onClick: () => {
        if (typeof onPull === 'function') {
          onPull();
        }
      },
    });
    row.insertBefore(btn, row.firstChild);
  };

  watchHostDom(addBtn, 'mountLukerBackupManagerButton');
}

/**
 * TauriTavern「数据迁移」扩展注入：在原生「导出当前数据」按钮旁插入「从宿主拉取」。
 * 该扩展挂在 `#extensions_settings2`（扩展列表），没有账户面板入口。
 * @param {() => void} [onPull] 点击后执行宿主拉取
 */
export function mountTtDataMigrationButton(onPull) {
  if (typeof document === 'undefined') return;
  const BTN_ID = 'st-pack-transfer-tt-btn';

  const addBtn = () => {
    if (document.getElementById(BTN_ID)) return;
    const nativeExport = document.getElementById('data_migration_export_button');
    const toolbar = nativeExport?.parentElement;
    if (!toolbar) return;

    const btn = makeHostButton({
      id: BTN_ID,
      icon: 'fa-right-left',
      label: t('hostInject.pull'),
      title: t('hostInject.pullTitleSame'),
      onClick: () => {
        if (typeof onPull === 'function') onPull();
      },
    });
    toolbar.insertBefore(btn, nativeExport);
  };

  watchHostDom(addBtn, 'mountTtDataMigrationButton');
}

/**
 * PureTavern「数据管理」弹层注入：在原生「导出 ZIP」按钮同级插入「从宿主拉取」。
 * 弹层由一方扩展 `pure-tavern-data-management` 在打开时渲染，故仍需 watchHostDom。
 * @param {() => void} [onPull] 点击后按原生模块勾选执行拉取
 */
export function mountPtDataManagementButton(onPull) {
  if (typeof document === 'undefined') return;
  const BTN_ID = 'st-pack-transfer-pt-btn';

  const addBtn = () => {
    if (document.getElementById(BTN_ID)) return;
    const nativeExport = document.getElementById('ptdm-export');
    const toolbar = nativeExport?.parentElement;
    if (!toolbar) return;

    const btn = makeHostButton({
      id: BTN_ID,
      icon: 'fa-right-left',
      label: t('hostInject.pull'),
      title: t('hostInject.pullTitleModule'),
      onClick: () => {
        if (typeof onPull === 'function') onPull();
      },
    });
    toolbar.insertBefore(btn, nativeExport);
  };

  watchHostDom(addBtn, 'mountPtDataManagementButton');
}
