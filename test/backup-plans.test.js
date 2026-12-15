/**
 * 备份计划契约与执行器（冻结契约 §1.3 + 传输审计 §B.3）
 *
 * 覆盖：
 * 1. `normalizeBackupPlan` 垃圾输入不抛、字段齐全、默认丢弃前缀与硬保护；
 * 2. `isPlanDue` 的启用/时间/注入时钟语义；
 * 3. 可见期心跳执行一次并持久化三件套；
 * 4. 隐藏即停表（断言 clearTimer 被调用且未执行）；
 * 5. 错失补跑标注 `catchUp:true`；
 * 6. 指数退避重试 3 次后写 failed；成功后不再重试；
 * 7. 忙态跳过（不排队、执行 0 次）；
 * 8. 两条计划同时到点：各自独立执行、失败计数互不污染。
 *
 * 全部假时钟 / 假定时器，**禁真实 sleep、禁真实 setInterval、禁真实 IndexedDB**。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  BACKUP_PLAN_FIELDS,
  DEFAULT_DROP_PREFIXES,
  PROTECTED_PREFIXES,
  classifyPrunePath,
  computeNextRunAt,
  isPlanDue,
  normalizeBackupPlan,
  resolveDropPrefixes,
} from '../src/core/backup-plans.js';
import {
  BACKUP_PLAN_REQUIRES_OPEN_PAGE,
  CATCH_UP_GRACE_MS,
  MAX_ATTEMPTS,
  ONLY_WHILE_PAGE_OPEN_NOTE,
  createBackupPlanRunner,
  isExecutionSuccess,
  notifyHostEvent,
} from '../src/app/backup-plan-runner.js';
import { listBackupPlans, removeBackupPlan, saveBackupPlan } from '../src/storage/db.js';

/**
 * 固定「现在」= 本地时间 2026-01-05 12:00。
 *
 * 用本地时间构造（而不是 UTC）是为了让 `daily` 用例的期望值与时区无关：
 * `atHHMM` 本身是本地墙钟语义，基准若取 UTC，断言就会随机器时区漂移。
 */
const T0 = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();

/** 可控时钟。 */
function makeClock(start = T0) {
  let value = start;
  return {
    now: () => value,
    set: (next) => { value = next; },
    advance: (ms) => { value += ms; },
  };
}

/**
 * 定时器桩（**不自动兑现**）：只登记句柄与延时，供断言「注册了什么、清掉了没有」。
 *
 * 专用于 `start()` / 可见性路径 —— 那里关心的是「有没有排期 / 有没有停表」，
 * 若自动兑现，心跳会自续期成死循环（那正是真实 setInterval 的行为，但测试不需要跑它）。
 */
function makeTimers() {
  let seq = 0;
  const pending = new Map();
  let cleared = 0;
  return {
    setTimer(fn, ms) {
      seq += 1;
      const handle = seq;
      // 真实定时器「到点即消失」：桩必须同样自删，否则 pendingCount 会把已兑现的句柄
      // 也算进去，断言「续期一条」会变成「两条」。
      pending.set(handle, {
        ms,
        fn: (...args) => {
          pending.delete(handle);
          return fn(...args);
        },
      });
      return handle;
    },
    clearTimer(handle) {
      cleared += 1;
      pending.delete(handle);
    },
    pendingCount: () => pending.size,
    clearedCount: () => cleared,
    delays: () => [...pending.values()].map((e) => e.ms),
    /** 待执行句柄快照（手动兑现特定一条，用于心跳自续期用例）。 */
    handles: () => [...pending.values()],
  };
}

/**
 * 定时器桩（**立即兑现**）：`setTimer` 用微任务立刻执行回调，并把 `ms` 记进台账。
 *
 * 专用于执行路径 —— 退避等待若挂到真实/sleep 桩上，`tick()` 会永远悬着；
 * 立即兑现后 `await tick()` 就能收敛，而 `ms` 仍可逐项断言（1s / 2s / 4s）。
 */
function makeImmediateTimers() {
  let seq = 0;
  const delays = [];
  return {
    setTimer(fn, ms) {
      seq += 1;
      delays.push(ms);
      queueMicrotask(fn);
      return seq;
    },
    clearTimer: () => {},
    delays,
  };
}

/** 归一化后的最小可用计划（enabled + 已到点）。 */
function makePlan(overrides = {}, now = T0) {
  return normalizeBackupPlan({
    id: 'plan-a',
    name: '每晚备份',
    enabled: true,
    schedule: { kind: 'interval', everyMin: 60 },
    target: { platform: 'st' },
    cloud: { provider: 's3', mode: 'full' },
    nextRunAt: now - 1,
    ...overrides,
  }, now);
}

describe('normalizeBackupPlan · 契约字段与非法值收敛', () => {
  it('空输入与垃圾输入均不抛，且补齐全部契约字段', () => {
    for (const junk of [undefined, null, 'x', 42, [], true, Symbol('s')]) {
      const plan = normalizeBackupPlan(junk, T0);
      for (const field of BACKUP_PLAN_FIELDS) {
        expect(plan, `字段缺失: ${field}`).toHaveProperty(field);
      }
      // 垃圾输入必须被收敛为「未启用」，绝不能让自动备份自己启动。
      expect(plan.enabled).toBe(false);
      expect(typeof plan.id).toBe('string');
      expect(plan.reasons.length).toBeGreaterThan(0);
    }
  });

  it('dropPrefixes 默认等于 ["backups/","user/"]，且默认行为与 index.js 现状同义', () => {
    const plan = normalizeBackupPlan({}, T0);
    expect(plan.prune.dropPrefixes).toEqual(['backups/', 'user/']);
    expect(DEFAULT_DROP_PREFIXES).toEqual(['backups/', 'user/']);
    expect(Object.isFrozen(DEFAULT_DROP_PREFIXES)).toBe(true);
  });

  it('protectedPrefixes 恒为 4 条且计划里塞什么都改不掉', () => {
    const tampered = normalizeBackupPlan({
      prune: { protectedPrefixes: ['chats/'] },
    }, T0);
    expect(tampered.prune.protectedPrefixes).toEqual([
      'chats/', 'characters/', 'worlds/', 'group chats/',
    ]);
    expect(Object.isFrozen(PROTECTED_PREFIXES)).toBe(true);
    expect(PROTECTED_PREFIXES.length).toBe(4);

    const emptied = normalizeBackupPlan({ prune: { protectedPrefixes: [] } }, T0);
    expect(emptied.prune.protectedPrefixes.length).toBe(4);
  });

  it('丢弃前缀与硬保护冲突时保护优先（冲突项被剔除并留下可读原因）', () => {
    const plan = normalizeBackupPlan({
      prune: { dropPrefixes: ['chats/', 'backups/', 'chats/角色'] },
    }, T0);
    // chats/ 与 chats/角色 都在保护前缀之下 ⇒ 只剩 backups/
    expect(plan.prune.dropPrefixes).toEqual(['backups/']);
    expect(plan.reasons.some((r) => r.includes('保护优先'))).toBe(true);

    const { prefixes, rejected } = resolveDropPrefixes(['worlds/', 'user/']);
    expect(prefixes).toEqual(['user/']);
    expect(rejected.map((r) => r.prefix)).toEqual(['worlds/']);

    // 反斜杠 / 大小写 / 缺尾斜杠都要归一后再判定，否则硬保护会在真实包上静默失效
    expect(resolveDropPrefixes(['Group Chats\\私聊']).prefixes).toEqual([]);
    expect(resolveDropPrefixes(['CHATS']).prefixes).toEqual([]);

    expect(classifyPrunePath('chats/角色/会话.jsonl', plan)).toBe('protected');
    expect(classifyPrunePath('backups/old.zip', plan)).toBe('dropped');
    expect(classifyPrunePath('lorebooks/x.json', plan)).toBe('kept');
  });

  it('未知 schedule.kind / 非法平台 / 非法模式一律回落默认并留原因，不崩', () => {
    const plan = normalizeBackupPlan({
      enabled: true,
      schedule: { kind: 'cron', everyMin: -5, atHHMM: '99:99' },
      source: { kind: 'ftp' },
      target: { platform: 'android', splitMb: 'abc' },
      cloud: { provider: 'ftp', mode: 'mirror', retention: 999 },
      lastResult: { status: 'exploded' },
    }, T0);
    expect(plan.schedule.kind).toBe('interval');
    expect(plan.schedule.everyMin).toBe(1); // 负数收敛到下限
    expect(plan.schedule.atHHMM).toBe('03:00');
    expect(plan.source.kind).toBe('host');
    expect(plan.target.platform).toBe('st');
    expect(plan.target.splitMb).toBe(0);
    expect(plan.cloud.provider).toBe('s3');
    expect(plan.cloud.mode).toBe('full');
    expect(plan.cloud.retention).toBe(99);
    expect(plan.lastResult.status).toBe('never');
    expect(plan.reasons.length).toBeGreaterThanOrEqual(6);
  });

  it('归一化幂等（二次归一不产生新原因）', () => {
    const once = normalizeBackupPlan({ id: 'p', enabled: true, schedule: { kind: 'daily', atHHMM: '7:05' } }, T0);
    const twice = normalizeBackupPlan(once, T0);
    expect(twice.reasons).toEqual([]);
    expect(twice.schedule).toEqual(once.schedule);
    expect(twice.schedule.atHHMM).toBe('07:05');
  });
});

describe('isPlanDue · 到期判定', () => {
  it('enabled=false 一律 false', () => {
    expect(isPlanDue({ enabled: false, nextRunAt: T0 - 1 }, T0)).toBe(false);
    expect(isPlanDue({ enabled: true, nextRunAt: T0 - 1 }, T0)).toBe(true);
  });

  it('nextRunAt 在过去 ⇒ true，未来 ⇒ false，now 注入生效', () => {
    const plan = { enabled: true, nextRunAt: T0 };
    expect(isPlanDue(plan, T0)).toBe(true);
    expect(isPlanDue(plan, T0 - 1)).toBe(false);
    expect(isPlanDue(plan, () => T0 + 1)).toBe(true);
  });

  it('缺 nextRunAt / 非法值 / 非对象一律 false（不因缺字段自行启动）', () => {
    expect(isPlanDue({ enabled: true }, T0)).toBe(false);
    expect(isPlanDue({ enabled: true, nextRunAt: 'soon' }, T0)).toBe(false);
    expect(isPlanDue(null, T0)).toBe(false);
    expect(isPlanDue('plan', T0)).toBe(false);
  });

  it('computeNextRunAt：interval 加分钟，daily 取下一个固定时刻', () => {
    expect(computeNextRunAt({ schedule: { kind: 'interval', everyMin: 30 } }, T0)).toBe(T0 + 30 * 60_000);

    const localDaily = (dayOffset, hours, minutes) => (
      new Date(2026, 0, 5 + dayOffset, hours, minutes, 0, 0).getTime()
    );
    // 当天 13:00 尚未到 ⇒ 当天
    expect(computeNextRunAt({ schedule: { kind: 'daily', atHHMM: '13:00' } }, T0)).toBe(localDaily(0, 13, 0));
    // 当天 11:00 已过 ⇒ 顺延次日
    expect(computeNextRunAt({ schedule: { kind: 'daily', atHHMM: '11:00' } }, T0)).toBe(localDaily(1, 11, 0));
    // 正好等于基准时刻 ⇒ 视为已过，顺延次日（不得原地重跑）
    expect(computeNextRunAt({ schedule: { kind: 'daily', atHHMM: '12:00' } }, T0)).toBe(localDaily(1, 12, 0));
  });
});

/**
 * 装配全注入执行器 + 观测记录。
 *
 * @param {object} options
 * @param {Array<object>} [options.plans] 计划清单
 * @param {function} [options.executePlan] 执行体
 * @param {function} [options.isBusy] 忙态探测
 * @param {'visible'|'hidden'} [options.visibilityState]
 * @param {'immediate'|'manual'} [options.timers='immediate'] 定时器桩形态
 */
function makeHarness({
  plans = [makePlan()],
  executePlan = async () => ({ ok: true }),
  isBusy = () => false,
  visibilityState = 'visible',
  timers: timersMode = 'immediate',
} = {}) {
  const clock = makeClock();
  const timers = timersMode === 'manual' ? makeTimers() : makeImmediateTimers();
  const states = [];
  const saved = [];
  const executed = [];
  const savePlan = vi.fn(async (plan) => { saved.push(plan); return true; });
  let visible = visibilityState;

  const runner = createBackupPlanRunner({
    listPlans: async () => plans.map((p) => ({ ...p, prune: { ...p.prune } })),
    savePlan,
    executePlan: async (plan, ctx) => {
      executed.push({ planId: plan?.id, ...ctx });
      return executePlan(plan, ctx);
    },
    isBusy,
    onState: (state) => states.push(state),
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    visibility: () => visible,
    retryBaseDelayMs: 1_000,
    retryMaxDelayMs: 4_000,
  });

  return {
    runner,
    clock,
    timers,
    states,
    saved,
    executed,
    savePlan,
    hide: () => { visible = 'hidden'; },
    show: () => { visible = 'visible'; },
  };
}

describe('createBackupPlanRunner · 可见期心跳', () => {
  it('tick 对到点计划执行 1 次，并持久化 lastRunAt / nextRunAt / lastResult', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const h = makeHarness({ plans: [plan] });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(h.executed).toHaveLength(1);
    expect(h.executed[0].planId).toBe('plan-a');
    expect(outcome.ran).toHaveLength(1);
    expect(h.saved).toHaveLength(1);
    const persisted = h.saved[0];
    expect(persisted.lastRunAt).toBe(T0);
    expect(persisted.nextRunAt).toBe(T0 + 60 * 60_000); // interval 60 分钟
    expect(persisted.lastResult).toEqual({ status: 'success', at: T0, reason: '' });
    // 契约形状：持久化对象不得漏字段
    for (const field of BACKUP_PLAN_FIELDS) expect(persisted).toHaveProperty(field);

    // 每条状态都带开放期声明（UI 任何一条都能如实展示）
    expect(h.states.length).toBeGreaterThan(0);
    for (const state of h.states) {
      expect(state.requiresOpenPage).toBe(true);
      expect(state.note).toBe(ONLY_WHILE_PAGE_OPEN_NOTE);
    }
  });

  it('未到点 ⇒ 不执行、不写盘', async () => {
    const h = makeHarness({ plans: [makePlan({ nextRunAt: T0 + 60_000 })] });
    const outcome = await h.runner.tick({ trigger: 'timer' });
    expect(h.executed).toHaveLength(0);
    expect(h.saved).toHaveLength(0);
    expect(outcome.ran).toEqual([]);
  });

  it('无计划 / 全部 disabled ⇒ 直接返回且不注册空定时器', async () => {
    const empty = makeHarness({ plans: [], timers: 'manual' });
    expect(await empty.runner.start()).toEqual({ started: false, reason: 'no-enabled-plans' });
    expect(empty.timers.pendingCount()).toBe(0);

    const disabled = makeHarness({ plans: [makePlan({ enabled: false })], timers: 'manual' });
    expect(await disabled.runner.start()).toEqual({ started: false, reason: 'no-enabled-plans' });
    expect(disabled.timers.pendingCount()).toBe(0);
    expect(disabled.executed).toHaveLength(0);
  });

  it('有心跳时若计划被全部停用 ⇒ 下一次 tick 后不再续期（无空转定时器）', async () => {
    const plan = makePlan({ nextRunAt: T0 + 60_000 });
    const clock = makeClock();
    const timers = makeTimers();
    const states = [];
    let plans = [plan];

    const runner = createBackupPlanRunner({
      listPlans: async () => plans,
      savePlan: async () => true,
      executePlan: async () => ({ ok: true }),
      onState: (s) => states.push(s),
      now: clock.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      visibility: () => 'visible',
    });

    await runner.start();
    expect(timers.pendingCount()).toBe(1);

    // 用户把唯一的计划停用后，心跳兑现一次：tick 报 idle，且**不得**再排下一次。
    plans = [];
    const fired = [...timers.handles()];
    expect(fired).toHaveLength(1);
    await fired[0].fn();
    expect(timers.pendingCount()).toBe(0);
    expect(states.some((s) => s.type === 'idle' && s.reason === 'no-enabled-plans')).toBe(true);
    expect(runner.isStarted()).toBe(false);
  });

  it('心跳自续期：正常收敛时排下一次（等效 setInterval 且无重入）', async () => {
    const plan = makePlan({ nextRunAt: T0 + 60_000 });
    const clock = makeClock();
    const timers = makeTimers();
    const runner = createBackupPlanRunner({
      listPlans: async () => [plan],
      savePlan: async () => true,
      executePlan: async () => ({ ok: true }),
      now: clock.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      visibility: () => 'visible',
    });

    await runner.start();
    const first = timers.handles()[0];
    await first.fn();
    expect(timers.pendingCount()).toBe(1); // 续期一条，不是零也不是两条
    runner.dispose();
    expect(timers.pendingCount()).toBe(0);
  });

  it('start 在有计划时注册心跳，且心跳间隔 ≤60s', async () => {
    const h = makeHarness({ plans: [makePlan({ nextRunAt: T0 + 60_000 })], timers: 'manual' });
    const result = await h.runner.start();
    expect(result.started).toBe(true);
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.timers.delays()[0]).toBeLessThanOrEqual(60_000);
    h.runner.stop();
    expect(h.timers.pendingCount()).toBe(0);
  });
});

describe('createBackupPlanRunner · 隐藏即停表', () => {
  it('visibility=hidden ⇒ 不执行且 clearTimer 被调用', async () => {
    // 未到点：确保 start() 本身不会先跑一次，隐藏后的断言只反映可见性闸门。
    const plan = makePlan({ nextRunAt: T0 + 60 * 60_000 });
    const clock = makeClock();
    const timers = makeTimers();
    const clearSpy = vi.fn(timers.clearTimer);
    const states = [];
    const executePlan = vi.fn(async () => ({ ok: true }));
    let visible = 'visible';

    const runner = createBackupPlanRunner({
      listPlans: async () => [plan],
      savePlan: async () => true,
      executePlan,
      onState: (s) => states.push(s),
      now: clock.now,
      setTimer: timers.setTimer,
      clearTimer: clearSpy,
      visibility: () => visible,
    });

    await runner.start();
    expect(timers.pendingCount()).toBe(1);
    expect(executePlan).not.toHaveBeenCalled();

    visible = 'hidden';
    const outcome = await runner.tick({ trigger: 'timer' });
    expect(outcome).toEqual({ skipped: 'hidden', ran: [] });
    expect(executePlan).not.toHaveBeenCalled();
    expect(clearSpy).toHaveBeenCalled();
    expect(timers.pendingCount()).toBe(0);
    expect(states.some((s) => s.type === 'visibility' && s.visibility === 'hidden')).toBe(true);

    // 隐藏后 start 也不得注册定时器
    const hiddenStart = await runner.start();
    expect(hiddenStart).toEqual({ started: false, reason: 'hidden' });
    expect(timers.pendingCount()).toBe(0);
  });
});

describe('createBackupPlanRunner · 错失补跑', () => {
  it('nextRunAt 远在过去 ⇒ onState 收到 catchUp:true', async () => {
    const plan = makePlan({ nextRunAt: T0 - 10 * CATCH_UP_GRACE_MS });
    const h = makeHarness({ plans: [plan] });

    await h.runner.tick({ trigger: 'timer' });

    const startState = h.states.find((s) => s.type === 'plan-start');
    expect(startState).toBeTruthy();
    expect(startState.catchUp).toBe(true);
    expect(startState.lateBy).toBeGreaterThan(CATCH_UP_GRACE_MS);
    expect(h.executed).toHaveLength(1);
  });

  it('按时到点（迟到在宽限内）⇒ catchUp:false', async () => {
    const plan = makePlan({ nextRunAt: T0 });
    const h = makeHarness({ plans: [plan] });
    await h.runner.tick({ trigger: 'timer' });
    expect(h.states.find((s) => s.type === 'plan-start').catchUp).toBe(false);
  });

  it('start 时 nextRunAt 已过 ⇒ 立即补跑一次', async () => {
    const plan = makePlan({ nextRunAt: T0 - 5 * 60_000 });
    const h = makeHarness({ plans: [plan] });
    const result = await h.runner.start();
    expect(result.started).toBe(true);
    expect(h.executed).toHaveLength(1);
    expect(h.states.find((s) => s.type === 'plan-start').catchUp).toBe(true);
    h.runner.stop();
  });
});

describe('createBackupPlanRunner · 指数退避重试', () => {
  it('连续失败 ⇒ 总调用 3 次，写 failed，退避 1s/2s', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const executePlan = vi.fn(async () => ({ ok: false, reason: '网络不可达' }));
    const h = makeHarness({ plans: [plan], executePlan });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(executePlan).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(outcome.ran[0].status).toBe('failed');
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].lastResult.status).toBe('failed');
    expect(h.saved[0].lastResult.reason).toBe('网络不可达');
    expect(h.saved[0].lastRunAt).toBe(T0);
    // 退避基数 1s、翻倍到 2s（第三次尝试前不再排期）
    const retryStates = h.states.filter((s) => s.type === 'plan-retry');
    expect(retryStates.map((s) => s.delayMs)).toEqual([1_000, 2_000]);
    expect(h.states.filter((s) => s.type === 'plan-failed')).toHaveLength(1);
  });

  it('执行体抛错同样计入重试，且不冒泡出 tick', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const executePlan = vi.fn(async () => { throw new Error('宿主端点 500'); });
    const h = makeHarness({ plans: [plan], executePlan });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(executePlan).toHaveBeenCalledTimes(3);
    expect(outcome.ran[0].reason).toBe('宿主端点 500');
    expect(h.saved[0].lastResult).toEqual({ status: 'failed', at: T0, reason: '宿主端点 500' });
  });

  it('首次成功后立即停止，不再重试', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const executePlan = vi.fn(async () => ({ ok: true }));
    const h = makeHarness({ plans: [plan], executePlan });

    await h.runner.tick({ trigger: 'timer' });

    expect(executePlan).toHaveBeenCalledTimes(1);
    expect(h.states.filter((s) => s.type === 'plan-retry')).toHaveLength(0);
    expect(h.saved[0].lastResult.status).toBe('success');
  });

  it('第二次成功 ⇒ 共 2 次调用，结果 success', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    let calls = 0;
    const executePlan = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? { ok: false, reason: '抖动' } : { ok: true };
    });
    const h = makeHarness({ plans: [plan], executePlan });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(executePlan).toHaveBeenCalledTimes(2);
    expect(outcome.ran[0].status).toBe('success');
    expect(h.saved[0].lastResult.status).toBe('success');
  });

  it('isExecutionSuccess 的判定矩阵', () => {
    expect(isExecutionSuccess(undefined)).toBe(true);
    expect(isExecutionSuccess(true)).toBe(true);
    expect(isExecutionSuccess(false)).toBe(false);
    expect(isExecutionSuccess({ ok: false })).toBe(false);
    expect(isExecutionSuccess({ success: false })).toBe(false);
    expect(isExecutionSuccess({ status: 'failed' })).toBe(false);
    expect(isExecutionSuccess({ error: new Error('x') })).toBe(false);
    expect(isExecutionSuccess({ status: 'success' })).toBe(true);
  });
});

describe('createBackupPlanRunner · 互斥与多计划', () => {
  it('isBusy()=true ⇒ 跳过，executePlan 0 次，且不排队堆积', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const h = makeHarness({ plans: [plan], isBusy: () => true });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(h.executed).toHaveLength(0);
    expect(outcome.skipped).toBe('busy');
    expect(h.states.some((s) => s.type === 'plan-skipped' && s.skipped === 'busy')).toBe(true);
    // 跳过不改 nextRunAt：忙态结束后的下一次 tick 仍会补跑
    expect(h.saved).toHaveLength(0);
    expect(isPlanDue(plan, T0)).toBe(true);
  });

  it('两条计划同时到点 ⇒ 各自执行，失败计数互不污染', async () => {
    const a = makePlan({ id: 'plan-a', name: 'A' }, T0);
    const b = makePlan({ id: 'plan-b', name: 'B' }, T0);
    const attempts = { 'plan-a': 0, 'plan-b': 0 };
    const executePlan = vi.fn(async (plan) => {
      attempts[plan.id] += 1;
      return plan.id === 'plan-a'
        ? { ok: true }
        : (attempts[plan.id] >= 2 ? { ok: true } : { ok: false, reason: 'B 抖动' });
    });
    const h = makeHarness({ plans: [a, b], executePlan });

    const outcome = await h.runner.tick({ trigger: 'timer' });

    expect(outcome.ran).toHaveLength(2);
    expect(attempts['plan-a']).toBe(1); // 首次即成功，未被 B 的失败拖累
    expect(attempts['plan-b']).toBe(2);
    const byId = Object.fromEntries(h.saved.map((p) => [p.id, p]));
    expect(byId['plan-a'].lastResult.status).toBe('success');
    expect(byId['plan-b'].lastResult.status).toBe('success');
    expect(h.states.filter((s) => s.type === 'plan-retry').map((s) => s.planId)).toEqual(['plan-b']);
  });

  it('一个计划失败不影响另一个计划的成功与持久化', async () => {
    const a = makePlan({ id: 'plan-a' }, T0);
    const b = makePlan({ id: 'plan-b' }, T0);
    const executePlan = vi.fn(async (plan) => (plan.id === 'plan-a'
      ? { ok: false, reason: 'A 挂了' }
      : { ok: true }));
    const h = makeHarness({ plans: [a, b], executePlan });

    await h.runner.tick({ trigger: 'timer' });

    const byId = Object.fromEntries(h.saved.map((p) => [p.id, p]));
    expect(byId['plan-a'].lastResult.status).toBe('failed');
    expect(byId['plan-b'].lastResult.status).toBe('success');
    expect(h.saved).toHaveLength(2);
  });
});

describe('createBackupPlanRunner · 宿主事件触发', () => {
  it('未授权事件的计划不跑；授权者跑一次，60s 内重复事件被去重', async () => {
    const plan = makePlan({
      id: 'plan-evt',
      nextRunAt: T0 + 24 * 60 * 60_000,
      triggers: { onHostEvent: true, events: ['CHAT_CHANGED'] },
    });
    const h = makeHarness({ plans: [plan] });

    const first = await h.runner.notifyHostEvent('CHAT_CHANGED', { chatId: 'c1' });
    expect(first.accepted).toBe(1);
    expect(h.executed).toHaveLength(1);
    expect(h.states.find((s) => s.type === 'plan-start').trigger).toBe('host-event');

    const second = await h.runner.notifyHostEvent('CHAT_CHANGED', { chatId: 'c1' });
    expect(second.accepted).toBe(0);
    expect(second.skipped).toBe(1);
    expect(h.executed).toHaveLength(1);
    expect(h.states.some((s) => s.type === 'event-deduped')).toBe(true);

    // 不在授权清单里的事件：既不去重也不执行
    const other = await h.runner.notifyHostEvent('GENERATION_ENDED');
    expect(other.accepted).toBe(0);
    expect(other.skipped).toBe(0);
    expect(h.executed).toHaveLength(1);
  });

  it('宿主事件到来时若 isBusy 跳过，不污染去重台账，空闲后同事件仍可触发', async () => {
    const plan = makePlan({
      id: 'plan-busy-evt',
      nextRunAt: T0 + 24 * 60 * 60_000,
      triggers: { onHostEvent: true, events: ['CHAT_CHANGED'] },
    });
    let busy = true;
    const h = makeHarness({ plans: [plan], isBusy: () => busy });

    const skippedWhileBusy = await h.runner.notifyHostEvent('CHAT_CHANGED', { chatId: 'c1' });
    expect(skippedWhileBusy.accepted).toBe(0);
    expect(h.executed).toHaveLength(0);

    busy = false;
    const retried = await h.runner.notifyHostEvent('CHAT_CHANGED', { chatId: 'c1' });
    expect(retried.accepted).toBe(1);
    expect(h.executed).toHaveLength(1);
  });

  it('去重窗口过后同一事件可再次触发（计划到点判定仍生效）', async () => {
    const plan = makePlan({
      id: 'plan-evt',
      nextRunAt: T0 + 24 * 60 * 60_000,
      triggers: { onHostEvent: true, events: ['CHAT_CHANGED'] },
    });
    const h = makeHarness({ plans: [plan] });

    await h.runner.notifyHostEvent('CHAT_CHANGED');
    // 计划成功后 nextRunAt 被推到未来：此时到点判定拦住第二次，去重不是唯一闸门
    const again = await h.runner.notifyHostEvent('CHAT_CHANGED');
    expect(again.accepted).toBe(0);
    expect(h.executed).toHaveLength(1);
  });

  it('模块级 notifyHostEvent 在无执行器时安全返回', async () => {
    // 先销毁本用例之前可能残留的执行器（模块级入口只转交给最近一个活跃执行器）。
    const previous = makeHarness({ plans: [], timers: 'manual' });
    previous.runner.dispose();
    expect(await notifyHostEvent('CHAT_CHANGED')).toEqual({
      accepted: 0, skipped: 0, event: 'CHAT_CHANGED', ran: [],
    });
  });

  it('executor 的 notifyHostEvent 与模块级入口指向同一执行器', async () => {
    const plan = makePlan({
      id: 'plan-evt',
      nextRunAt: T0 + 24 * 60 * 60_000,
      triggers: { onHostEvent: true, events: ['GENERATION_ENDED'] },
    });
    const h = makeHarness({ plans: [plan] });
    const viaModule = await notifyHostEvent('GENERATION_ENDED');
    expect(viaModule.accepted).toBe(1);
    expect(h.executed).toHaveLength(1);
    expect(viaModule.ran).toHaveLength(1);
    h.runner.dispose();
  });
});

describe('硬声明 · 绝不承诺后台保活', () => {
  it('常量与说明字符串齐全，且每条状态都带开放期声明', async () => {
    expect(BACKUP_PLAN_REQUIRES_OPEN_PAGE).toBe(true);
    expect(ONLY_WHILE_PAGE_OPEN_NOTE).toBe('备份计划仅在酒馆页面打开期间生效');

    const h = makeHarness({ plans: [makePlan({ nextRunAt: T0 - 1 })] });
    await h.runner.tick({ trigger: 'timer' });
    expect(h.states.length).toBeGreaterThan(0);
    for (const state of h.states) {
      expect(state.requiresOpenPage).toBe(true);
      expect(state.note).toBe(ONLY_WHILE_PAGE_OPEN_NOTE);
    }
    expect(h.runner.requiresOpenPage).toBe(true);
    expect(h.runner.note).toBe(ONLY_WHILE_PAGE_OPEN_NOTE);
  });

  it('dispose 后一切入口为 no-op（不再执行、不再写盘）', async () => {
    // 未到点：start() 只排心跳不执行，后续断言只反映 dispose 之后的行为。
    const plan = makePlan({ nextRunAt: T0 + 6 * 60 * 60_000 });
    const h = makeHarness({ plans: [plan], timers: 'manual' });
    await h.runner.start();
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.executed).toHaveLength(0);

    const savedBefore = h.saved.length;
    h.runner.dispose();
    expect(h.timers.pendingCount()).toBe(0);
    expect(await h.runner.tick({ trigger: 'timer' })).toEqual({ skipped: 'disposed', ran: [] });
    expect(await h.runner.start()).toEqual({ started: false, reason: 'disposed' });
    expect(h.executed).toHaveLength(0);
    expect(h.saved).toHaveLength(savedBefore);
  });

  it('持久化失败可观测但不改变执行结论', async () => {
    const plan = makePlan({ nextRunAt: T0 - 1 });
    const clock = makeClock();
    const states = [];
    const runner = createBackupPlanRunner({
      listPlans: async () => [plan],
      savePlan: async () => { throw new Error('配额已满'); },
      executePlan: async () => ({ ok: true }),
      onState: (s) => states.push(s),
      now: clock.now,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    const outcome = await runner.tick({ trigger: 'timer' });
    expect(outcome.ran[0].status).toBe('success');
    expect(states.some((s) => s.type === 'persist-failed' && s.error === '配额已满')).toBe(true);
    runner.dispose();
  });
});

describe('db.js · 备份计划持久化在无 IndexedDB 环境优雅降级', () => {
  it('saveBackupPlan 返回 false、listBackupPlans 返回 []、removeBackupPlan 返回 false，且不抛', async () => {
    // Node 测试环境没有 window.indexedDB：三个 API 必须安全空值。
    await expect(saveBackupPlan({ id: 'p1', name: 'x' })).resolves.toBe(false);
    await expect(listBackupPlans()).resolves.toEqual([]);
    await expect(removeBackupPlan('p1')).resolves.toBe(false);

    // 非法入参同样不抛
    await expect(saveBackupPlan(null)).resolves.toBe(false);
    await expect(saveBackupPlan({ name: '缺 id' })).resolves.toBe(false);
    await expect(removeBackupPlan('')).resolves.toBe(false);
    await expect(removeBackupPlan(null)).resolves.toBe(false);
  });
});
