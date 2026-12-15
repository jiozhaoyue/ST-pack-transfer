/**
 * 备份计划执行器（纯前端 · 可见期心跳 · 三触发器 · 指数退避）
 *
 * 对应 `docs/PLAN-v1.0.0-upgrade.md` §1.3 与传输审计 §B.3：
 * 计划语义在 `src/core/backup-plans.js`（纯逻辑），本文件只负责**调度与状态广播**，
 * 执行体（拉取 → 修剪 → 转换 → 上传）由调用方通过 `executePlan` 注入。
 *
 * 三条硬声明（绝不承诺后台保活）：
 * 1. 宿主是单页应用，**没有任何后台进程**；页面关闭即停，`BACKUP_PLAN_REQUIRES_OPEN_PAGE`
 *    恒为 `true`，`ONLY_WHILE_PAGE_OPEN_NOTE` 是给用户看的原话。
 * 2. 每一次 `onState` 回调都带 `requiresOpenPage` 与 `note`，UI 无论渲染哪条状态都能
 *    如实告知「仅在酒馆页面打开期间生效」。
 * 3. 依赖全部注入（时钟 / 定时器 / 可见性 / 计划读写 / 执行体 / 忙态探测），
 *    故单测可完全确定性推进，不需要真实 sleep 或真实 setInterval。
 *
 * 触发器（三选一，全在前端可解释）：
 * - a. 可见期心跳：`document.visibilityState === 'visible'` 时才排下一次 tick（≤60s）；
 * - b. 宿主事件：`notifyHostEvent('CHAT_CHANGED' | 'GENERATION_ENDED')`，按计划授权 + 60s 去重；
 * - c. 错失补跑：启动/回到可见时若 `nextRunAt` 已过 ⇒ 立刻跑一次并标 `catchUp: true`。
 */

import {
  BACKUP_PLAN_FIELDS,
  RESULT_STATUSES,
  computeNextRunAt,
  isPlanDue,
  normalizeBackupPlan,
  persistablePlan,
} from '../core/backup-plans.js';
/* 运行器层文案统一走 i18n（2026-12-08 守卫扩到 src/app/**）。 */
import { t } from '../i18n/index.js';

/* ────────────────────────── 对外声明（硬契约） ────────────────────────── */

/** 备份计划**必然**依赖宿主页面处于打开状态；不存在后台守护进程。 */
export const BACKUP_PLAN_REQUIRES_OPEN_PAGE = true;

/**
 * 给用户看的原话（UI 必须原样展示，不得改写成「定时自动备份」）。
 *
 * ⚠️ 刻意保留中文字面量、不走 i18n（`i18n-guard:allow`）：
 * 这是一条**契约级文案**——`test/backup-plans.test.js` 断言它的确切内容，
 * `onState` 的 `note` 字段在多处（备份计划卡、宿主通知）要求逐字一致；
 * 若改成 `t()`，语言切换会让同一份计划在不同时刻呈现不同文案，
 * 与「原话承诺」的语义冲突。新增语言时应作为新常量补充，而非替换本条。
 * i18n-guard:allow
 */
export const ONLY_WHILE_PAGE_OPEN_NOTE = '备份计划仅在酒馆页面打开期间生效';

/** 心跳窗口上限：60 秒（更长的间隔会让「错过的计划」补跑延迟明显）。 */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/** 同一宿主事件对同一计划的去重窗口（60 秒内不重复触发）。 */
export const EVENT_DEDUPE_MS = 60_000;

/** 单次执行的总尝试次数（含首次）——3 次后停止本轮，写 failed。 */
export const MAX_ATTEMPTS = 3;

/** 退避基数：1s / 2s（第三次尝试前），可注入覆盖。 */
export const RETRY_BASE_DELAY_MS = 1_000;

/** 退避延迟上限。 */
export const RETRY_MAX_DELAY_MS = 30_000;

/** 迟于 `nextRunAt` 超过该值即视为「错失」而非「按时」。 */
export const CATCH_UP_GRACE_MS = 60_000;

/** 触发来源枚举（`onState` 的 `trigger` 字段取值）。 */
export const TRIGGER_SOURCES = Object.freeze({
  TIMER: 'timer',
  START: 'start',
  VISIBLE: 'visible',
  HOST_EVENT: 'host-event',
});

/* ────────────────────────── 默认依赖（globalThis，不假设存在） ────────────────────────── */

const g = typeof globalThis !== 'undefined' ? globalThis : {};

function defaultSetTimer(fn, ms) {
  if (typeof g.setTimeout === 'function') return g.setTimeout(fn, ms);
  // 无定时器环境（Node 主线程降级/受限沙箱）：退化为微任务，绝不静默变成「永不执行」。
  g.queueMicrotask(fn);
  return null;
}

function defaultClearTimer(handle) {
  if (handle == null) return;
  if (typeof g.clearTimeout === 'function') g.clearTimeout(handle);
}

function defaultVisibility() {
  if (typeof g.document !== 'undefined' && g.document && typeof g.document.visibilityState === 'string') {
    return g.document.visibilityState;
  }
  // 无 document（Node / 单测）：按可见处理，由调用方注入覆盖。
  return 'visible';
}

/** 依注入的 setTimer 生成延时；不依赖真实 sleep，单测可用假定时器立即兑现。 */
function makeDelay(setTimer) {
  return (ms) => new Promise((resolve) => {
    setTimer(() => resolve(), ms);
  });
}

/** 提取可读失败原因（字符串 / Error / 对象）。 */
function reasonOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message || value.name || t('app.runner.unknownError');
  if (typeof value === 'object') {
    const inner = value.reason ?? value.error ?? value.message;
    if (typeof inner === 'string' && inner) return inner;
    if (inner instanceof Error) return inner.message || inner.name || t('app.runner.unknownError');
  }
  return '';
}

/**
 * 判断执行体返回值是否为「成功」。
 *
 * 显式失败信号：`false` / `{ok:false}` / `{success:false}` / `{status:'failed'}`
 * / 带 `error`。未给出任何结论（`undefined` / 普通对象）按成功处理——执行体
 * 不表态时不能凭空判失败，否则会把「已完成的备份」重复跑三遍。
 */
export function isExecutionSuccess(result) {
  if (result == null) return true;
  if (result === true) return true;
  if (result === false) return false;
  if (typeof result !== 'object') return true;
  if (result.ok === false || result.success === false) return false;
  if (result.status === 'failed' || result.status === 'error') return false;
  if (result.error) return false;
  return true;
}

/* ────────────────────────── 模块级事件转发 ────────────────────────── */

/** 最近一个未销毁的执行器（供 `notifyHostEvent` 模块级入口转交）。 */
let activeRunner = null;

/**
 * 宿主事件入口（模块级）。
 *
 * 宿主侧（ST 的 `eventSource`、Luker 的等价物）只需在事件回调里调用本函数，
 * 不关心有几个计划、也不关心谁在跑。没有执行器时安全返回 `{accepted:0}`。
 *
 * @param {string} eventName 如 `CHAT_CHANGED` / `GENERATION_ENDED`
 * @param {object} [detail] 附加信息（原样透传给 `onState`，不参与判定）
 * @returns {Promise<{accepted: number, skipped: number, event: string}>}
 */
export async function notifyHostEvent(eventName, detail = null) {
  if (!activeRunner) {
    return { accepted: 0, skipped: 0, event: String(eventName || ''), ran: [] };
  }
  return activeRunner.notifyHostEvent(eventName, detail);
}

/* ────────────────────────── 执行器工厂 ────────────────────────── */

/**
 * 创建备份计划执行器。
 *
 * @param {object} deps 全部依赖注入（缺省为空实现，绝不因缺依赖抛错）
 * @param {function(): Promise<Array<object>>} [deps.listPlans] 读取全部计划
 * @param {function(object): Promise<any>} [deps.savePlan] 持久化单个计划
 * @param {function(object): Promise<any>} [deps.executePlan] 执行计划（拉取→修剪→转换→上传）
 * @param {function(): boolean} [deps.isBusy] 全局忙态探测（转换/上传中 ⇒ 跳过）
 * @param {function(object): void} [deps.onState] 状态广播（每次均带开放期声明）
 * @param {function(): number} [deps.now] 时钟
 * @param {function(function, number): any} [deps.setTimer] 定时器
 * @param {function(any): void} [deps.clearTimer] 取消定时器
 * @param {function(): string} [deps.visibility] 可见性探测（返回 `visible` / `hidden`）
 * @param {number} [deps.heartbeatMs] 心跳间隔（被夹在 `[1000, HEARTBEAT_INTERVAL_MS]`）
 * @param {number} [deps.retryBaseDelayMs] 退避基数
 * @param {number} [deps.retryMaxDelayMs] 退避上限
 * @param {number} [deps.catchUpGraceMs] 错失判定阈值
 * @param {number} [deps.eventDedupeMs] 事件去重窗口
 * @param {number} [deps.maxAttempts] 总尝试次数
 * @returns {object} 执行器
 */
export function createBackupPlanRunner({
  listPlans = async () => [],
  savePlan = async () => {},
  executePlan = async () => ({ ok: true }),
  isBusy = () => false,
  onState = () => {},
  now = Date.now,
  setTimer = defaultSetTimer,
  clearTimer = defaultClearTimer,
  visibility = defaultVisibility,
  heartbeatMs = HEARTBEAT_INTERVAL_MS,
  retryBaseDelayMs = RETRY_BASE_DELAY_MS,
  retryMaxDelayMs = RETRY_MAX_DELAY_MS,
  catchUpGraceMs = CATCH_UP_GRACE_MS,
  eventDedupeMs = EVENT_DEDUPE_MS,
  maxAttempts = MAX_ATTEMPTS,
} = {}) {
  const heartbeat = Math.min(HEARTBEAT_INTERVAL_MS, Math.max(1_000, Number(heartbeatMs) || HEARTBEAT_INTERVAL_MS));
  const attemptsLimit = Math.max(1, Math.min(10, Number(maxAttempts) || MAX_ATTEMPTS));
  const delay = makeDelay(setTimer);

  /** @type {any} 心跳句柄 */
  let timerHandle = null;
  /** 已 start 且尚未 stop */
  let started = false;
  /** 已 dispose（此后一切入口为 no-op） */
  let disposed = false;
  /** 单次 tick 重入闸门（前一 tick 未收敛时不再叠加） */
  let ticking = false;
  /** 同一计划不并发执行 */
  const runningPlans = new Set();
  /** 事件去重台账：`<event>:<planId>` → 上次触发时刻 */
  const eventLedger = new Map();
  /** 最近一次状态（供 UI 首帧读取） */
  let lastState = null;

  const clock = () => {
    try {
      const value = Number(now());
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  const isVisible = () => {
    try {
      return String(visibility()) === 'visible';
    } catch {
      return false;
    }
  };

  /**
   * 统一状态广播：**每条**都携带开放期声明，UI 不可能渲染出「后台自动跑」的误解。
   * @param {object} payload
   */
  function emit(payload) {
    const state = {
      ...payload,
      requiresOpenPage: BACKUP_PLAN_REQUIRES_OPEN_PAGE,
      note: ONLY_WHILE_PAGE_OPEN_NOTE,
      at: clock(),
    };
    lastState = state;
    try {
      onState(state);
    } catch {
      /* 观察者异常不得中断调度：UI 渲染失败不等于备份失败 */
    }
    return state;
  }

  function stopTimer() {
    if (timerHandle == null) return false;
    clearTimer(timerHandle);
    timerHandle = null;
    return true;
  }

  function scheduleNext() {
    if (disposed || !started || !isVisible()) return;
    stopTimer();
    timerHandle = setTimer(() => {
      timerHandle = null;
      // 自续期：一次 tick 结束后再排下一次，避免重入重叠（等效 setInterval 且更稳）。
      // ⚠ 只有「本轮正常收敛」才续期：若 tick 报告无启用计划（`idle`），续期会造出
      // 空转定时器——正是契约禁止的「无 plan 时不注册空定时器」。
      // 返回 Promise 让调用方（含单测）能确定性地等到「续期完成」这一刻。
      return tick({ trigger: TRIGGER_SOURCES.TIMER })
        .then((outcome) => {
          if (outcome && outcome.skipped === 'no-enabled-plans') {
            started = false;
            stopTimer();
            return;
          }
          scheduleNext();
        })
        .catch((err) => {
          emit({ type: 'tick-error', error: reasonOf(err) });
          scheduleNext();
        });
    }, heartbeat);
  }

  /** 读取计划；读取失败按「无计划」处理并广播，绝不抛出。 */
  async function readPlans() {
    try {
      const plans = await listPlans();
      return Array.isArray(plans) ? plans.filter((p) => p && typeof p === 'object' && !Array.isArray(p)) : [];
    } catch (err) {
      emit({ type: 'plans-unreadable', error: reasonOf(err) });
      return [];
    }
  }

  /**
   * 执行单个计划：3 次尝试 + 指数退避，成功/失败都持久化三件套。
   * @param {object} plan 归一化计划
   * @param {{trigger: string, catchUp: boolean, event: string|null, detail: any}} context
   */
  async function runPlan(plan, context) {
    const startedAt = clock();
    let lastError = '';
    let attempts = 0;

    while (attempts < attemptsLimit) {
      attempts += 1;
      try {
        const result = await executePlan(plan, {
          attempt: attempts,
          trigger: context.trigger,
          catchUp: context.catchUp,
        });
        if (isExecutionSuccess(result)) {
          const finishedAt = clock();
          const nextRunAt = computeNextRunAt(plan, finishedAt);
          const next = {
            ...persistablePlan(plan),
            lastRunAt: finishedAt,
            nextRunAt,
            lastResult: { status: RESULT_STATUSES.SUCCESS, at: finishedAt, reason: '' },
          };
          await persist(next);
          emit({
            type: 'plan-success',
            planId: plan.id,
            planName: plan.name,
            trigger: context.trigger,
            catchUp: context.catchUp,
            event: context.event,
            attempts,
            lastRunAt: finishedAt,
            nextRunAt,
            lastResult: next.lastResult,
            startedAt,
          });
          return { planId: plan.id, status: RESULT_STATUSES.SUCCESS, attempts, nextRunAt };
        }
        lastError = reasonOf(result) || t('app.runner.execNotSuccess');
      } catch (err) {
        lastError = reasonOf(err) || t('app.runner.execThrew');
      }

      if (attempts < attemptsLimit) {
        const wait = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** (attempts - 1));
        emit({
          type: 'plan-retry',
          planId: plan.id,
          planName: plan.name,
          trigger: context.trigger,
          catchUp: context.catchUp,
          event: context.event,
          attempts,
          maxAttempts: attemptsLimit,
          delayMs: wait,
          reason: lastError,
        });
        await delay(wait);
        if (disposed) break;
      }
    }

    const failedAt = clock();
    const nextRunAt = computeNextRunAt(plan, failedAt);
    const next = {
      ...persistablePlan(plan),
      lastRunAt: failedAt,
      nextRunAt,
      lastResult: { status: RESULT_STATUSES.FAILED, at: failedAt, reason: lastError },
    };
    await persist(next);
    emit({
      type: 'plan-failed',
      planId: plan.id,
      planName: plan.name,
      trigger: context.trigger,
      catchUp: context.catchUp,
      event: context.event,
      attempts,
      maxAttempts: attemptsLimit,
      reason: lastError,
      lastRunAt: failedAt,
      nextRunAt,
      lastResult: next.lastResult,
      startedAt,
    });
    return { planId: plan.id, status: RESULT_STATUSES.FAILED, attempts, reason: lastError };
  }

  /** 持久化：失败只广播不抛（本轮执行结果已确定，落盘失败要可观测而非静默）。 */
  async function persist(plan) {
    try {
      await savePlan(plan);
      return true;
    } catch (err) {
      emit({ type: 'persist-failed', planId: plan && plan.id, error: reasonOf(err) });
      return false;
    }
  }

  /** 计划是否授权某个宿主事件。 */
  function allowsEvent(plan, eventName) {
    const triggers = plan.triggers || {};
    if (triggers.onHostEvent !== true) return false;
    const events = Array.isArray(triggers.events) ? triggers.events : [];
    return events.length === 0 || events.includes(eventName);
  }

  /**
   * 心跳 tick：对每个到点计划执行一次；忙则跳过（不排队）。
   *
   * @param {object} [options]
   * @param {string} [options.trigger='timer'] 触发来源
   * @param {boolean} [options.catchUp] 是否允许标注补跑（缺省按迟到时长判定）
   * @param {string|null} [options.event] 宿主事件名（事件触发路径）
   * @param {any} [options.detail] 事件附加信息
   * @param {string[]|null} [options.onlyPlanIds] 限定计划集（事件触发路径用）
   * @returns {Promise<{skipped?: string, ran: Array<object>}>}
   */
  async function tick({
    trigger = TRIGGER_SOURCES.TIMER,
    catchUp = null,
    event = null,
    detail = null,
    onlyPlanIds = null,
    requireDue = true,
  } = {}) {
    if (disposed) return { skipped: 'disposed', ran: [] };
    if (!isVisible()) {
      // 隐藏即停表：可见期心跳不得在后台继续排队（浏览器也会节流，语义必须一致）。
      const cleared = stopTimer();
      emit({ type: 'visibility', visibility: 'hidden', cleared, trigger });
      return { skipped: 'hidden', ran: [] };
    }
    if (ticking) return { skipped: 'in-flight', ran: [] };

    ticking = true;
    try {
      const plans = await readPlans();
      const enabled = plans.filter((p) => p.enabled === true);
      if (!enabled.length) {
        // 无计划 / 全部停用：不留空定时器空转。
        stopTimer();
        emit({ type: 'idle', reason: 'no-enabled-plans', trigger, plans: plans.length });
        return { skipped: 'no-enabled-plans', ran: [] };
      }

      const at = clock();
      const scope = Array.isArray(onlyPlanIds) ? new Set(onlyPlanIds) : null;
      const due = enabled
        .map((p) => normalizeBackupPlan(p, at))
        .filter((p) => (scope ? scope.has(p.id) : true))
        // 事件触发是「此刻就该备份」：授权与去重已在 notifyHostEvent 判定，
        // 这里若再要求 nextRunAt 到点，事件永远跑不起来（计划排期本在未来）。
        .filter((p) => (requireDue ? isPlanDue(p, at) : true));

      if (!due.length) return { ran: [] };

      if (isBusy()) {
        // 互斥：忙就跳过，**不排队**（排队会让多个计划在空闲瞬间一起压上来）。
        for (const plan of due) {
          emit({
            type: 'plan-skipped',
            skipped: 'busy',
            planId: plan.id,
            planName: plan.name,
            trigger,
            event,
            nextRunAt: plan.nextRunAt,
          });
        }
        // 有意不改 nextRunAt：忙态消失后的下一次 tick 会立刻补跑，不丢这一轮。
        return { skipped: 'busy', ran: [] };
      }

      const ran = [];
      for (const plan of due) {
        if (disposed || !isVisible()) break;
        if (runningPlans.has(plan.id)) {
          emit({ type: 'plan-skipped', skipped: 'running', planId: plan.id, planName: plan.name, trigger });
          continue;
        }
        const lateBy = Math.max(0, at - (Number(plan.nextRunAt) || at));
        const isCatchUp = catchUp == null
          ? (lateBy > catchUpGraceMs
            || trigger === TRIGGER_SOURCES.START
            || trigger === TRIGGER_SOURCES.VISIBLE)
          : catchUp === true;

        runningPlans.add(plan.id);
        emit({
          type: 'plan-start',
          planId: plan.id,
          planName: plan.name,
          trigger,
          catchUp: isCatchUp,
          lateBy,
          event,
          detail,
          nextRunAt: plan.nextRunAt,
        });
        try {
          // 逐条串行：失败计数各自独立，互不污染（两条计划各自 3 次尝试）。
          ran.push(await runPlan(plan, { trigger, catchUp: isCatchUp, event, detail }));
        } finally {
          runningPlans.delete(plan.id);
        }
      }
      return { ran };
    } finally {
      ticking = false;
    }
  }

  /**
   * 宿主事件触发：只跑授权了该事件且去重窗口已过的计划。
   *
   * @param {string} eventName
   * @param {object} [detail]
   * @returns {Promise<{accepted: number, skipped: number, event: string, ran: Array<object>}>}
   */
  async function notifyHostEvent(eventName, detail = null) {
    const event = typeof eventName === 'string' ? eventName.trim() : '';
    if (!event) return { accepted: 0, skipped: 0, event, ran: [] };
    if (disposed) return { accepted: 0, skipped: 0, event, ran: [] };
    if (!isVisible()) {
      const cleared = stopTimer();
      emit({ type: 'visibility', visibility: 'hidden', cleared, trigger: TRIGGER_SOURCES.HOST_EVENT, event });
      return { accepted: 0, skipped: 0, event, ran: [] };
    }

    const plans = await readPlans();
    const at = clock();
    const eligible = [];
    let skipped = 0;
    for (const raw of plans) {
      if (raw.enabled !== true) continue;
      const plan = normalizeBackupPlan(raw, at);
      if (!allowsEvent(plan, event)) continue;
      const key = `${event}:${plan.id}`;
      const last = eventLedger.get(key);
      if (last != null && at - last < eventDedupeMs) {
        skipped += 1;
        emit({
          type: 'event-deduped',
          planId: plan.id,
          planName: plan.name,
          event,
          sinceMs: at - last,
          dedupeMs: eventDedupeMs,
        });
        continue;
      }
      eligible.push(plan.id);
    }

    if (!eligible.length) {
      return { accepted: 0, skipped, event, ran: [] };
    }

    // 事件触发也走同一 tick：保留互斥、补跑判定与重试语义，避免第二套执行路径。
    const outcome = await tick({
      trigger: TRIGGER_SOURCES.HOST_EVENT,
      event,
      detail,
      onlyPlanIds: eligible,
      // 事件触发是「此刻就该备份」，不按迟到阈值降级成普通轮次。
      catchUp: false,
      // 授权与去重已判定 ⇒ 不再要求 nextRunAt 到点（否则排期在未来的计划永不响应事件）。
      requireDue: false,
    });
    const ran = outcome.ran || [];
    // 只有真正执行了备份的计划才记入去重账本；若 tick 因 busy/in-flight 跳过，不误吞后续合法事件。
    for (const entry of ran) {
      if (entry?.planId) eventLedger.set(`${event}:${entry.planId}`, at);
    }
    return { accepted: ran.length, skipped, event, ran };
  }

  /**
   * 启动：清一次历史、按需注册心跳、并做一次「错失补跑」。
   *
   * @param {object} [options]
   * @param {boolean} [options.catchUp=true] 启动时是否允许补跑
   * @returns {Promise<{started: boolean, reason?: string, ran?: Array<object>}>}
   */
  async function start({ catchUp = true } = {}) {
    if (disposed) return { started: false, reason: 'disposed' };
    if (!isVisible()) {
      started = false;
      // 如实上报：只有真的摘掉了句柄才报 cleaned=true（G-34 禁假成功）。
      const cleared = stopTimer();
      emit({ type: 'visibility', visibility: 'hidden', cleared, trigger: TRIGGER_SOURCES.START });
      return { started: false, reason: 'hidden' };
    }
    started = true;
    const plans = await readPlans();
    const enabled = plans.filter((p) => p.enabled === true);
    if (!enabled.length) {
      // 不注册空定时器空转；计划被启用时调用方再调一次 start()。
      started = false;
      stopTimer();
      emit({ type: 'idle', reason: 'no-enabled-plans', trigger: TRIGGER_SOURCES.START, plans: plans.length });
      return { started: false, reason: 'no-enabled-plans' };
    }

    const outcome = await tick({ trigger: TRIGGER_SOURCES.START, catchUp: catchUp === true ? true : null });
    scheduleNext();
    return { started: true, ran: outcome.ran || [] };
  }

  /** 停止：清定时器，保留 started 语义（可再 start）。 */
  function stop() {
    started = false;
    const cleared = stopTimer();
    emit({ type: 'stopped', cleared });
    return cleared;
  }

  /**
   * 可见性变更入口（宿主 `visibilitychange` 回调）。
   * 可见 ⇒ 重新 start（含错失补跑）；隐藏 ⇒ 停表。
   *
   * @param {string} [state='visible']
   */
  async function handleVisibilityChange(state = 'visible') {
    if (disposed) return { started: false, reason: 'disposed' };
    if (String(state) === 'visible') {
      return start({ catchUp: true });
    }
    started = false;
    const cleared = stopTimer();
    emit({ type: 'visibility', visibility: String(state), cleared, trigger: TRIGGER_SOURCES.VISIBLE });
    return { started: false, reason: 'hidden' };
  }

  /** 销毁：停表 + 拒绝后续一切入口。 */
  function dispose() {
    disposed = true;
    started = false;
    const cleared = stopTimer();
    runningPlans.clear();
    eventLedger.clear();
    if (activeRunner === runner) activeRunner = null;
    emit({ type: 'disposed', cleared });
  }

  const runner = {
    /** 硬声明常量（UI 直接读执行器，避免二次 import） */
    requiresOpenPage: BACKUP_PLAN_REQUIRES_OPEN_PAGE,
    note: ONLY_WHILE_PAGE_OPEN_NOTE,
    heartbeatMs: heartbeat,
    maxAttempts: attemptsLimit,
    start,
    stop,
    tick,
    dispose,
    notifyHostEvent,
    handleVisibilityChange,
    /** @returns {object|null} 最近一次状态（已带开放期声明） */
    getLastState: () => lastState,
    /** 供 UI 断言字段完整性（契约面） */
    fields: BACKUP_PLAN_FIELDS,
    isRunning: () => ticking || runningPlans.size > 0,
    isStarted: () => started,
  };

  activeRunner = runner;
  return runner;
}
