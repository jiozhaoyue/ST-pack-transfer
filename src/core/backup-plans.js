/**
 * 备份计划（Backup Plan）· 归一化 / 到期判定 / 修剪归类（纯逻辑）
 *
 * 对应 `docs/PLAN-v1.0.0-upgrade.md` §1.3 冻结契约与
 * `.trellis/audit` 传输审计 §B.3（计划持久化形状、硬保护前缀、补跑）。
 *
 * 三条硬约束（改动前先读）：
 * 1. **纯逻辑**：零 DOM / 零 fetch / 零 IndexedDB / 零宿主嗅探；时钟可注入。
 *    调度与存储分别由 `src/app/backup-plan-runner.js` 与 `src/storage/db.js` 负责。
 * 2. **不静默改变既有语义**：`prune.dropPrefixes` 默认值**恒等于** `DEFAULT_DROP_PREFIXES`
 *    （`['backups/', 'user/']`），与 `index.js` 现状 `applyPullDefaults(id, ['backups/', 'user/'])`
 *    完全同义；用户在计划里改成 `[]` 才表示「连 backups/ 也一起备份」。
 * 3. **硬保护不可配置**：`prune.protectedPrefixes` 恒等于 `PROTECTED_PREFIXES`，
 *    计划里塞什么都不生效；drop 前缀与它冲突时**保护优先**（丢弃规则被剔除）。
 */

/* `export-modes.js` 是纯常量文件（零副作用、无 zip 依赖），在此复用避免两处各写
   一份扩展模式枚举 —— G-25 单一真源。 */
import { EXTENSION_MODES } from './export-modes.js';

/* ────────────────────────── 冻结常量（契约面） ────────────────────────── */

/**
 * 默认丢弃前缀（冻结真源）。
 *
 * 与 `index.js` 现有的 `applyPullDefaults(id, ['backups/', 'user/'])` 同值同义：
 * 备份计划首次创建时不传 prune 就得到这两个前缀，行为与「一键自动备份」一致。
 * @type {ReadonlyArray<string>}
 */
export const DEFAULT_DROP_PREFIXES = Object.freeze(['backups/', 'user/']);

/**
 * 硬保护前缀（冻结真源，**不可被计划覆盖**）。
 *
 * 与 `workbench-view.js` 的 `applyPullDefaults` 保护名单同源：这四类目录
 * 是恢复的刚需，任何自动修剪都不允许丢弃。
 * @type {ReadonlyArray<string>}
 */
export const PROTECTED_PREFIXES = Object.freeze([
  'chats/',
  'characters/',
  'worlds/',
  'group chats/',
]);

/** 计划字段全集（契约面；单测据此断言「补齐了全部字段」）。 */
export const BACKUP_PLAN_FIELDS = Object.freeze([
  'id',
  'name',
  'enabled',
  'schedule',
  'source',
  'prune',
  'target',
  'cloud',
  'triggers',
  'lastRunAt',
  'nextRunAt',
  'lastResult',
]);

/** 调度类型：间隔分钟 / 每日固定时刻。 */
export const SCHEDULE_KINDS = Object.freeze({ INTERVAL: 'interval', DAILY: 'daily' });

/** 拉取来源：宿主备份端点 / PureTavern 原生导出。 */
export const SOURCE_KINDS = Object.freeze({ HOST: 'host', PT: 'pt' });

/**
 * 目标平台代码。**必须与 `transform.js` 的 `TARGETS` 取值一致**。
 *
 * 这里不复用 `TARGETS`：`transform.js` 会拖进整条 zip 管线，让一个每分钟心跳的
 * 调度模块间接依赖压缩库，既增包体也可能引入循环依赖。故本模块零重依赖。
 */
export const TARGET_PLATFORMS = Object.freeze(['st', 'l', 'tt', 'pt']);

/** 云端上传模式：整包快照 / 内容寻址备份集 / 原包名直传。 */
export const CLOUD_MODES = Object.freeze({ FULL: 'full', SET: 'set', PLAIN: 'plain' });

/** 云端协议。 */
export const CLOUD_PROVIDERS = Object.freeze({ S3: 's3', WEBDAV: 'webdav' });

/** 计划最近一次执行结果状态。 */
export const RESULT_STATUSES = Object.freeze({
  NEVER: 'never',
  SUCCESS: 'success',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

/** 宿主事件名（触发入口只认这些名字，未知名字按自定义事件处理）。 */
export const HOST_EVENTS = Object.freeze(['CHAT_CHANGED', 'GENERATION_ENDED']);

/** 归一化默认值（集中一处，便于 UI 与单测对齐）。 */
export const PLAN_DEFAULTS = Object.freeze({
  name: '备份计划',
  intervalMinutes: 360,
  dailyAt: '03:00',
  splitMb: 0,
  retention: 10,
  provider: 's3',
  cloudMode: 'full',
  platform: 'st',
  sourceKind: 'host',
  extensionMode: 'full',
});

/** 归一边界（超界一律收敛到边界值，不抛错）。 */
export const PLAN_LIMITS = Object.freeze({
  minIntervalMinutes: 1,
  maxIntervalMinutes: 7 * 24 * 60,
  /** 0 表示不分卷；非零时最低 1 MB（`splitter.js` 的 `MIN_SPLIT_MB`）。 */
  minSplitMb: 1,
  maxSplitMb: 2048,
  minRetention: 1,
  maxRetention: 99,
});

/* ────────────────────────── 小工具（内部） ────────────────────────── */

/** 非数组对象或空对象。 */
function objectOr(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 非空字符串或空串。 */
function textOr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 毫秒时间戳或 null（拒绝 NaN / 负数 / Infinity）。 */
function timestampOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/** 解析 `now` 入参：数字时间戳、函数或未提供。 */
function resolveNow(now) {
  if (typeof now === 'function') {
    try {
      const value = timestampOrNull(now());
      if (value != null) return value;
    } catch { /* 时钟函数异常：回落到 Date.now，绝不因测试桩写错而崩 */ }
    return Date.now();
  }
  const value = timestampOrNull(now);
  return value != null ? value : Date.now();
}

/** 整数收敛：非法值取默认，超界取边界。 */
function clampInt(value, { fallback, min, max }) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

/* ────────────────────────── 前缀归一与归类 ────────────────────────── */

/**
 * 归一化单个路径前缀：反斜杠转正斜杠、去掉 `./` 与根斜杠、补尾斜杠、统一小写。
 *
 * 统一小写是**保守方向**：宿主数据目录大小写并不统一（`Group Chats` / `group chats`），
 * 若按大小写敏感比较，硬保护会在真实包上**静默失效**——这是最不能接受的一种失效。
 *
 * @param {string} prefix
 * @returns {string} 归一化前缀；空串表示根（调用方须当作「无前缀」处理）
 */
export function normalizePrefix(prefix) {
  if (typeof prefix !== 'string') return '';
  let value = prefix.trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  while (value.startsWith('/')) value = value.slice(1);
  if (!value) return '';
  if (!value.endsWith('/')) value += '/';
  return value.toLowerCase();
}

/** 前缀列表归一：去空、去重、保序；非数组一律回落 fallback 副本。 */
function normalizePrefixList(value, fallback) {
  if (!Array.isArray(value)) return fallback.map((p) => normalizePrefix(p));
  const seen = new Set();
  const list = [];
  for (const item of value) {
    const prefix = normalizePrefix(item);
    if (!prefix || seen.has(prefix)) continue;
    seen.add(prefix);
    list.push(prefix);
  }
  return list;
}

/** 路径是否命中任一条前缀（含前缀本身的父子关系）。 */
function matchesAnyPrefix(path, prefixes) {
  if (!path) return false;
  for (const prefix of prefixes) {
    if (!prefix) continue;
    if (path === prefix || path.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 解析「有效的丢弃前缀」：与硬保护前缀冲突的一律剔除（**保护优先**）。
 *
 * 冲突判定是双向的：
 * - 丢弃项落在保护前缀之下（`chats/私聊.jsonl`）⇒ 剔除；
 * - 丢弃项是保护前缀的父级（`''`、`group`）⇒ 剔除，否则一条 `group/`
 *   就能把 `group chats/` 连带丢掉。
 *
 * @param {unknown} dropPrefixes
 * @returns {{ prefixes: string[], rejected: Array<{prefix: string, protectedBy: string}> }}
 */
export function resolveDropPrefixes(dropPrefixes) {
  const protectedList = PROTECTED_PREFIXES.map((p) => normalizePrefix(p));
  const prefixes = [];
  const rejected = [];
  for (const prefix of normalizePrefixList(dropPrefixes, DEFAULT_DROP_PREFIXES)) {
    const conflict = protectedList.find(
      (guard) => guard === prefix || prefix.startsWith(guard) || guard.startsWith(prefix),
    );
    if (conflict) {
      rejected.push({ prefix, protectedBy: conflict });
      continue;
    }
    prefixes.push(prefix);
  }
  return { prefixes, rejected };
}

/**
 * 归类一个条目路径：硬保护 / 被修剪 / 保留。
 *
 * 保护优先于丢弃：同一个路径既命中 `chats/` 又命中某条自定义丢弃前缀时返回 `protected`。
 *
 * @param {string} path 包内条目路径（如 `chats/角色名/会话.jsonl`）
 * @param {object|null} [plan] 备份计划；未提供时用默认丢弃前缀
 * @returns {'protected'|'dropped'|'kept'}
 */
export function classifyPrunePath(path, plan = null) {
  const normalized = normalizePrefix(path);
  if (!normalized) return 'kept';
  if (matchesAnyPrefix(normalized, PROTECTED_PREFIXES.map((p) => normalizePrefix(p)))) {
    return 'protected';
  }
  const effective = plan && plan.prune
    ? resolveDropPrefixes(plan.prune.dropPrefixes).prefixes
    : normalizePrefixList(undefined, DEFAULT_DROP_PREFIXES);
  return matchesAnyPrefix(normalized, effective) ? 'dropped' : 'kept';
}

/* ────────────────────────── 时刻解析与推进 ────────────────────────── */

/**
 * 解析 `HH:MM` 时刻。
 * @param {unknown} value
 * @returns {{hours: number, minutes: number}|null}
 */
export function parseHHMM(value) {
  if (typeof value !== 'string') return null;
  const matched = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!matched) return null;
  const hours = Number(matched[1]);
  const minutes = Number(matched[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/** 把 `{hours, minutes}` 格式化为 `HH:MM`。 */
function formatHHMM({ hours, minutes }) {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * 计算下一次应跑时刻（毫秒时间戳）。
 *
 * - `interval`：`from + everyMin 分钟`；
 * - `daily`：`from` 之后的**第一个** `atHHMM`（本地时区；当天已过则顺延到次日）。
 *
 * @param {object} plan
 * @param {number|function():number} [from=Date.now]
 * @returns {number}
 */
export function computeNextRunAt(plan, from = Date.now) {
  const base = resolveNow(from);
  const schedule = objectOr(plan && plan.schedule);
  if (schedule.kind === SCHEDULE_KINDS.DAILY) {
    const at = parseHHMM(schedule.atHHMM) || parseHHMM(PLAN_DEFAULTS.dailyAt);
    const cursor = new Date(base);
    const candidate = new Date(
      cursor.getFullYear(),
      cursor.getMonth(),
      cursor.getDate(),
      at.hours,
      at.minutes,
      0,
      0,
    );
    if (candidate.getTime() <= base) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  const everyMin = clampInt(schedule.everyMin, {
    fallback: PLAN_DEFAULTS.intervalMinutes,
    min: PLAN_LIMITS.minIntervalMinutes,
    max: PLAN_LIMITS.maxIntervalMinutes,
  });
  return base + everyMin * 60_000;
}

/**
 * 计划是否到点（`enabled === true` 且 `nextRunAt <= now`）。
 *
 * 未启用、缺 `nextRunAt`、`nextRunAt` 非法一律返回 `false`——自动备份**不得**因数据
 * 缺字段而自行启动。
 *
 * @param {object} plan
 * @param {number|function():number} [now=Date.now]
 * @returns {boolean}
 */
export function isPlanDue(plan, now = Date.now) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return false;
  if (plan.enabled !== true) return false;
  const nextRunAt = timestampOrNull(plan.nextRunAt);
  if (nextRunAt == null) return false;
  return nextRunAt <= resolveNow(now);
}

/* ────────────────────────── 归一化（契约主入口） ────────────────────────── */

/**
 * 归一化备份计划：补齐全部契约字段、非法值收敛到默认并记录可读原因。
 *
 * 幂等：`normalizeBackupPlan(normalizeBackupPlan(x))` 与一次调用等价
 * （第二次不会产生新的 `reasons`）。
 *
 * @param {unknown} plan 任意输入（含 null / 字符串 / 数组，均不抛错）
 * @param {number|function():number} [now=Date.now] 注入时钟（供单测确定性）
 * @returns {{
 *   id: string, name: string, enabled: boolean,
 *   schedule: {kind: string, everyMin: number, atHHMM: string},
 *   source: {kind: string, selection: object|null},
 *   prune: {dropPrefixes: string[], protectedPrefixes: string[], excludedPaths: string[],
 *           exportOptions: object, extensionMode: string, keepDev: boolean},
 *   target: {platform: string, splitMb: number},
 *   cloud: {provider: string, configRef: string, mode: string, setName: string, retention: number},
 *   triggers: {onHostEvent: boolean, events: string[]},
 *   lastRunAt: number|null, nextRunAt: number,
 *   lastResult: {status: string, at: number|null, reason: string},
 *   reasons: string[]
 * }}
 */
export function normalizeBackupPlan(plan, now = Date.now) {
  const at = resolveNow(now);
  /** @type {string[]} 归一化过程中被改写的可读原因（诊断用，非持久化必需） */
  const reasons = [];
  const source = plan && typeof plan === 'object' && !Array.isArray(plan) ? plan : null;
  if (!source) reasons.push('计划不是对象，已按默认值重建');

  /* id / name / enabled */
  const id = textOr(source && source.id);
  if (source && !id) reasons.push('缺少 id，保存前必须由调用方分配');

  const name = textOr(source && source.name) || PLAN_DEFAULTS.name;

  const enabled = Boolean(source && source.enabled === true);
  if (source && typeof source.enabled !== 'boolean') {
    reasons.push('enabled 不是布尔值，按「未启用」处理（自动备份不得因数据缺字段而自行启动）');
  }

  /* schedule */
  const scheduleIn = objectOr(source && source.schedule);
  let kind = scheduleIn.kind;
  if (kind !== SCHEDULE_KINDS.INTERVAL && kind !== SCHEDULE_KINDS.DAILY) {
    if (kind != null) {
      reasons.push(`schedule.kind=${String(kind)} 非法，回落 ${PLAN_DEFAULTS.intervalMinutes} 分钟间隔`);
    }
    kind = SCHEDULE_KINDS.INTERVAL;
  }
  if (scheduleIn.everyMin != null && !Number.isFinite(Number(scheduleIn.everyMin))) {
    reasons.push(`schedule.everyMin=${String(scheduleIn.everyMin)} 非法，回落 ${PLAN_DEFAULTS.intervalMinutes}`);
  }
  const everyMin = clampInt(scheduleIn.everyMin, {
    fallback: PLAN_DEFAULTS.intervalMinutes,
    min: PLAN_LIMITS.minIntervalMinutes,
    max: PLAN_LIMITS.maxIntervalMinutes,
  });
  const atHHMMRaw = textOr(scheduleIn.atHHMM);
  let atHHMM = PLAN_DEFAULTS.dailyAt;
  if (parseHHMM(atHHMMRaw)) {
    const parsed = parseHHMM(atHHMMRaw);
    atHHMM = formatHHMM(parsed);
  } else if (atHHMMRaw) {
    reasons.push(`schedule.atHHMM=${atHHMMRaw} 非法，回落 ${PLAN_DEFAULTS.dailyAt}`);
  }

  /* source */
  const sourceIn = objectOr(source && source.source);
  let sourceKind = sourceIn.kind;
  if (sourceKind !== SOURCE_KINDS.HOST && sourceKind !== SOURCE_KINDS.PT) {
    if (sourceKind != null) {
      reasons.push(`source.kind=${String(sourceKind)} 非法，回落 ${PLAN_DEFAULTS.sourceKind}`);
    }
    sourceKind = PLAN_DEFAULTS.sourceKind;
  }
  const selectionIn = sourceIn.selection;
  let selection = null;
  if (selectionIn != null && typeof selectionIn === 'object' && !Array.isArray(selectionIn)) {
    selection = { ...selectionIn };
  } else if (selectionIn != null) {
    reasons.push('source.selection 不是对象，按「宿主默认全选」处理');
  }

  /* prune */
  const pruneIn = objectOr(source && source.prune);
  const { prefixes: dropPrefixes, rejected } = resolveDropPrefixes(pruneIn.dropPrefixes);
  for (const item of rejected) {
    reasons.push(`丢弃前缀 ${item.prefix} 与硬保护前缀 ${item.protectedBy} 冲突，已剔除（保护优先）`);
  }
  const protectedList = PROTECTED_PREFIXES.map((p) => normalizePrefix(p));
  const excludedPaths = [];
  if (Array.isArray(pruneIn.excludedPaths)) {
    for (const raw of pruneIn.excludedPaths) {
      const path = textOr(raw);
      if (!path) continue;
      if (matchesAnyPrefix(normalizePrefix(path), protectedList)) {
        reasons.push(`排除项 ${path} 落在硬保护前缀内，已忽略`);
        continue;
      }
      excludedPaths.push(path);
    }
  } else if (pruneIn.excludedPaths != null) {
    reasons.push('prune.excludedPaths 不是数组，按「不额外排除」处理');
  }
  const exportOptionsIn = pruneIn.exportOptions;
  const exportOptions = exportOptionsIn && typeof exportOptionsIn === 'object' && !Array.isArray(exportOptionsIn)
    ? { ...exportOptionsIn }
    : {};
  if (exportOptionsIn != null && !(exportOptionsIn && typeof exportOptionsIn === 'object' && !Array.isArray(exportOptionsIn))) {
    reasons.push('prune.exportOptions 不是对象，按空选项处理');
  }
  let extensionMode = exportOptions.extensionMode;
  if (extensionMode !== EXTENSION_MODES.FULL
    && extensionMode !== EXTENSION_MODES.MANIFEST
    && extensionMode !== EXTENSION_MODES.BOTH) {
    if (extensionMode != null) {
      reasons.push(`prune.extensionMode=${String(extensionMode)} 非法，回落 ${PLAN_DEFAULTS.extensionMode}`);
    }
    extensionMode = PLAN_DEFAULTS.extensionMode;
  }
  const keepDev = pruneIn.keepDev === true;

  /* target */
  const targetIn = objectOr(source && source.target);
  let platform = targetIn.platform;
  if (!TARGET_PLATFORMS.includes(platform)) {
    if (platform != null) {
      reasons.push(`target.platform=${String(platform)} 非法，回落 ${PLAN_DEFAULTS.platform}`);
    }
    platform = PLAN_DEFAULTS.platform;
  }
  const splitInput = Number(targetIn.splitMb);
  let splitMb = 0;
  if (Number.isFinite(splitInput) && splitInput > 0) {
    splitMb = clampInt(splitInput, {
      fallback: 0,
      min: PLAN_LIMITS.minSplitMb,
      max: PLAN_LIMITS.maxSplitMb,
    });
  } else if (targetIn.splitMb != null && Number(targetIn.splitMb) !== 0) {
    reasons.push(`target.splitMb=${String(targetIn.splitMb)} 非法，按不分卷处理`);
  }

  /* cloud */
  const cloudIn = objectOr(source && source.cloud);
  const provider = Object.values(CLOUD_PROVIDERS).includes(cloudIn.provider)
    ? cloudIn.provider
    : (() => {
      if (cloudIn.provider != null) {
        reasons.push(`cloud.provider=${String(cloudIn.provider)} 非法，回落 ${PLAN_DEFAULTS.provider}`);
      }
      return PLAN_DEFAULTS.provider;
    })();
  let cloudMode = cloudIn.mode;
  if (cloudMode !== CLOUD_MODES.FULL && cloudMode !== CLOUD_MODES.SET && cloudMode !== CLOUD_MODES.PLAIN) {
    if (cloudMode != null) {
      reasons.push(`cloud.mode=${String(cloudMode)} 非法，回落 ${PLAN_DEFAULTS.cloudMode}`);
    }
    cloudMode = PLAN_DEFAULTS.cloudMode;
  }
  const retention = clampInt(cloudIn.retention, {
    fallback: PLAN_DEFAULTS.retention,
    min: PLAN_LIMITS.minRetention,
    max: PLAN_LIMITS.maxRetention,
  });

  /* triggers（可选扩展字段：不写就绝不因宿主事件自动跑） */
  const triggersIn = objectOr(source && source.triggers);
  const onHostEvent = triggersIn.onHostEvent === true;
  let events = HOST_EVENTS.slice();
  if (Array.isArray(triggersIn.events)) {
    const filtered = triggersIn.events.map((e) => textOr(e)).filter(Boolean);
    events = filtered.length ? filtered : [];
  } else if (triggersIn.events != null) {
    reasons.push('triggers.events 不是数组，按默认事件集处理');
  }

  /* 时间与结果 */
  const lastRunAt = timestampOrNull(source && source.lastRunAt);
  const nextRunAtInput = timestampOrNull(source && source.nextRunAt);
  if (source && source.nextRunAt != null && nextRunAtInput == null) {
    reasons.push('nextRunAt 非法，按当前时刻重新排期');
  }
  const schedule = { kind, everyMin, atHHMM };
  const nextRunAt = nextRunAtInput != null ? nextRunAtInput : computeNextRunAt({ schedule }, at);

  const lastResultIn = objectOr(source && source.lastResult);
  let status = lastResultIn.status;
  if (!Object.values(RESULT_STATUSES).includes(status)) {
    if (status != null) {
      reasons.push(`lastResult.status=${String(status)} 非法，回落 ${RESULT_STATUSES.NEVER}`);
    }
    status = RESULT_STATUSES.NEVER;
  }

  return {
    id,
    name,
    enabled,
    schedule,
    source: { kind: sourceKind, selection },
    prune: {
      dropPrefixes,
      protectedPrefixes: PROTECTED_PREFIXES.slice(),
      excludedPaths,
      exportOptions,
      extensionMode,
      keepDev,
    },
    target: { platform, splitMb },
    cloud: {
      provider,
      configRef: textOr(cloudIn.configRef),
      mode: cloudMode,
      setName: textOr(cloudIn.setName),
      retention,
    },
    triggers: { onHostEvent, events },
    lastRunAt,
    nextRunAt,
    lastResult: {
      status,
      at: timestampOrNull(lastResultIn.at),
      reason: textOr(lastResultIn.reason),
    },
    reasons,
  };
}

/**
 * 构造一个新计划的归一化对象（UI「新建计划」入口用）。
 *
 * @param {object} [overrides] 覆盖字段（形状同 `normalizeBackupPlan` 入参）
 * @param {{now?: number|function():number, id?: string}} [options]
 * @returns {ReturnType<typeof normalizeBackupPlan>}
 */
export function createBackupPlan(overrides = {}, { now = Date.now, id = '' } = {}) {
  const at = resolveNow(now);
  return normalizeBackupPlan({
    ...overrides,
    id: textOr(overrides && overrides.id) || id || `plan_${at}`,
    enabled: overrides && typeof overrides.enabled === 'boolean' ? overrides.enabled : true,
  }, at);
}

/**
 * 去掉诊断字段，得到可直接持久化的计划对象（严格等于契约形状）。
 * @param {object} plan 归一化后的计划
 * @returns {object}
 */
export function persistablePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const { reasons, ...rest } = plan;
  void reasons;
  return rest;
}
