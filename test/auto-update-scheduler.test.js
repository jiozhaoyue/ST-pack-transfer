import { describe, expect, it, vi } from 'vitest';
import { parseRepoUrl } from '../src/core/git-url.js';
import {
  parseRetryAfter,
  parseRateLimitReset,
  parseRateLimitHeaders,
  readResponseHeader,
  classifyHttpError,
  describeGitError,
  createGitRemote,
} from '../src/ui/git-remote.js';
import {
  createAutoUpdateScheduler,
  normalizeAutoUpdatePolicy,
  backoffDelaySec,
  rateLimitWaitMs,
  DEFAULT_AUTO_UPDATE_POLICY,
} from '../src/app/auto-update-scheduler.js';

/**
 * 调度器测试基线：零真实定时器、零真实网络。
 * 时间由 `clock.now` 驱动；`setTimer` 只记下回调，由用例显式 `fire()`。
 */
function makeClock(start = 1_000_000) {
  const clock = {
    now: start,
    timers: [],
    cleared: [],
    setTimer(fn, ms) {
      const handle = { fn, ms, id: clock.timers.length + 1 };
      clock.timers.push(handle);
      return handle;
    },
    clearTimer(handle) {
      clock.cleared.push(handle);
    },
    /** 触发最近一次排表的回调（模拟到点）。 */
    fire() {
      const last = clock.timers[clock.timers.length - 1];
      if (!last) throw new Error('没有已排定的定时器');
      return last.fn();
    },
    lastMs() {
      const last = clock.timers[clock.timers.length - 1];
      return last ? last.ms : null;
    },
  };
  return clock;
}

/** 默认策略覆盖：把最小间隔压到 1 秒，避免用例被 5 秒下限吃掉语义。 */
const POLICY = { autoUpdateMinIntervalSec: 1 };

function makeScheduler({ settings, clock, ...deps }) {
  return createAutoUpdateScheduler({
    loadSettings: () => settings,
    now: () => clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (h) => clock.clearTimer(h),
    ...deps,
  });
}

describe('自动更新调度器：总开关（审计缺口 4 / P0）', () => {
  it('extAutoToolsOn=false 时 tick 零请求、停表、状态清空', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: false,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion });
    const state = await scheduler.tick();
    expect(fetchVersion).not.toHaveBeenCalled();
    expect(clock.cleared.length).toBeGreaterThan(0);
    expect(state.stopped).toBe(true);
    expect(state.enabled).toBe(false);
    expect(state.rules).toEqual({});
  });

  it('start() 在总开关关闭时也不发请求，且不排定时器', () => {
    const clock = makeClock();
    const fetchVersion = vi.fn();
    const settings = {
      extAutoToolsOn: false,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion });
    const state = scheduler.start();
    expect(fetchVersion).not.toHaveBeenCalled();
    expect(clock.timers).toHaveLength(0);
    expect(state.rules).toEqual({});
  });

  it('总开关从开到关：再次 tick 立刻停表并清态（幽灵更新回归）', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion });
    scheduler.start();
    expect(scheduler.getState().rules.demo).toBeTruthy();

    settings.extAutoToolsOn = false;
    const state = await scheduler.tick();
    expect(state.rules).toEqual({});
    expect(state.stopped).toBe(true);
    expect(fetchVersion).not.toHaveBeenCalled();
  });
});

describe('自动更新调度器：到点判定', () => {
  it('到点执行一次 fetchVersion，未到点一次都不执行', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion, policy: POLICY });
    scheduler.start();
    const nextAt = scheduler.getState().rules.demo.nextAt;
    expect(nextAt).toBe(clock.now + 5000);

    /* 未到点：不检查。 */
    await scheduler.tick();
    expect(fetchVersion).not.toHaveBeenCalled();

    /* 到点：恰好一次。 */
    clock.now = nextAt;
    await scheduler.tick();
    expect(fetchVersion).toHaveBeenCalledTimes(1);
  });

  it('重复 tick 不会在同一时刻重复发请求（下一时刻已推后）', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion, policy: POLICY });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    await scheduler.tick();
    expect(fetchVersion).toHaveBeenCalledTimes(1);
  });
});

describe('自动更新调度器：lastAt 持久化（审计缺口 3）', () => {
  it('tick 后 persistLastAt 收到本次检查时刻', async () => {
    const clock = makeClock();
    const persistLastAt = vi.fn();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      persistLastAt,
      fetchVersion: async () => ({ ok: true, notModified: true }),
      policy: POLICY,
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    const ranAt = clock.now;
    await scheduler.tick();
    expect(persistLastAt).toHaveBeenCalledWith('demo', ranAt);
  });

  it('刷新重建（settings 带 lastAt）后首 tick 不立即重跑', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 300, lastAt: clock.now - 10_000 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion, policy: POLICY });
    scheduler.start();
    /* lastAt 是 10 秒前，间隔 300 秒 ⇒ 下一次还早。 */
    await scheduler.tick();
    expect(fetchVersion).not.toHaveBeenCalled();
    expect(scheduler.getState().rules.demo.nextAt).toBe(clock.now + 290_000);
  });

  it('lastAt 缺失时不把 0 当起点（首次也要等一个完整间隔）', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn(async () => ({ ok: true, notModified: true }));
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 60 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion, policy: POLICY });
    scheduler.start();
    await scheduler.tick();
    expect(fetchVersion).not.toHaveBeenCalled();
    expect(scheduler.getState().rules.demo.nextAt).toBe(clock.now + 60_000);
  });
});

describe('自动更新调度器：省流 notModified（审计缺口 1）', () => {
  it('notModified 不触发 applyUpdate，失败计数清零，按正常间隔排下一次', async () => {
    const clock = makeClock();
    const applyUpdate = vi.fn();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 30 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      applyUpdate,
      policy: POLICY,
      fetchVersion: async () => {
        clock.now += 10; // 检查本身耗时，验证 nextAt 以检查时刻起算
        return { ok: true, notModified: true, etag: 'W/"v1"' };
      },
    });
    scheduler.start();
    const startedAt = scheduler.getState().rules.demo.nextAt;
    clock.now = startedAt;
    await scheduler.tick();
    const state = scheduler.getState().rules;
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(state.demo.failures).toBe(0);
    /* 排下一次以「检查开始时刻」起算，与 persisted lastAt 同源，便于刷新后复算。 */
    expect(state.demo.lastAt).toBe(startedAt);
    expect(state.demo.nextAt).toBe(startedAt + 30_000);
  });

  it('fetchVersion 优先收到 knownSha 与 etag（条件请求契约）', async () => {
    const clock = makeClock();
    const seen = [];
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5, knownSha: 'aaa111', etag: 'W/"x"' } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async (req) => {
        seen.push(req);
        return { ok: true, notModified: true };
      },
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'demo', knownSha: 'aaa111', etag: 'W/"x"' });
  });
});

describe('自动更新调度器：版本变化', () => {
  it('mode=auto 且远端更高 ⇒ applyUpdate 调用', async () => {
    const clock = makeClock();
    const applyUpdate = vi.fn(async () => true);
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      applyUpdate,
      policy: POLICY,
      fetchVersion: async () => ({ ok: true, version: '2.0.0', localVersion: '1.0.0' }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(applyUpdate.mock.calls[0][0]).toMatchObject({
      name: 'demo',
      remoteVersion: '2.0.0',
      localVersion: '1.0.0',
    });
    expect(scheduler.getState().rules.demo.failures).toBe(0);
  });

  it('mode=notify ⇒ notify 调用且不 applyUpdate（无取消窗口时不自动装）', async () => {
    const clock = makeClock();
    const applyUpdate = vi.fn(async () => true);
    const notify = vi.fn();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'notify', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      applyUpdate,
      notify,
      policy: POLICY,
      fetchVersion: async () => ({ ok: true, version: '2.0.0', localVersion: '1.0.0' }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('mode=notify 且注入了 notifyWait（未取消）⇒ 通知后安装', async () => {
    const clock = makeClock();
    const applyUpdate = vi.fn(async () => true);
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'notify', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      applyUpdate,
      notify: () => {},
      notifyWait: async () => false,
      policy: POLICY,
      fetchVersion: async () => ({ ok: true, version: '2.0.0', localVersion: '1.0.0' }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(applyUpdate).toHaveBeenCalledTimes(1);
  });

  it('version 不高于本地 ⇒ 视为无变化，不安装也不计失败', async () => {
    const clock = makeClock();
    const applyUpdate = vi.fn();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      applyUpdate,
      policy: POLICY,
      fetchVersion: async () => ({ ok: true, version: '1.0.0', localVersion: '1.0.0' }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(applyUpdate).not.toHaveBeenCalled();
    expect(scheduler.getState().rules.demo.failures).toBe(0);
  });
});

describe('自动更新调度器：限流（审计缺口 2）', () => {
  it('retryAfterMs=3600000 ⇒ nextAt 直接跳到该时刻，不是 2 倍退避', async () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async () => ({ ok: false, status: 403, reason: 'rate-limited', retryAfterMs: 3_600_000 }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    const state = scheduler.getState().rules.demo;
    expect(state.nextAt).toBe(clock.now + 3_600_000);
    expect(state.rateLimitedUntil).toBe(clock.now + 3_600_000);
  });

  it('rateLimitResetMs 同理，且不退化成翻倍退避', async () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async () => ({ ok: false, status: 429, reason: 'rate-limited', rateLimitResetMs: 600_000 }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    const state = scheduler.getState().rules.demo;
    expect(state.nextAt).toBe(clock.now + 600_000);
    expect(state.rateLimitedUntil).toBe(clock.now + 600_000);
  });

  it('限流时刻超过 backoffMaxSec 上限时取上限，rateLimitedUntil 保留真实值', async () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: { ...POLICY, autoUpdateFailureBackoffMaxSec: 60 },
      fetchVersion: async () => ({ ok: false, status: 403, reason: 'rate-limited', retryAfterMs: 3_600_000 }),
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    const ranAt = clock.now;
    await scheduler.tick();
    const state = scheduler.getState().rules.demo;
    expect(state.nextAt).toBe(ranAt + 60_000);
    expect(state.rateLimitedUntil).toBe(ranAt + 3_600_000);
  });
});

describe('自动更新调度器：失败退避', () => {
  it('连续 2 次失败 ⇒ 间隔为 base*2^2；成功后归零', async () => {
    const clock = makeClock();
    let fail = true;
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 10 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async () => (fail ? { ok: false, status: 500, reason: 'http' } : { ok: true, notModified: true }),
    });
    scheduler.start();

    /* 第 1 次失败：failures=1 ⇒ 10 * 2^1 = 20 秒 */
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(scheduler.getState().rules.demo.failures).toBe(1);
    expect(scheduler.getState().rules.demo.nextAt).toBe(clock.now + 20_000);

    /* 第 2 次失败：failures=2 ⇒ 10 * 2^2 = 40 秒 */
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(scheduler.getState().rules.demo.failures).toBe(2);
    expect(scheduler.getState().rules.demo.nextAt).toBe(clock.now + 40_000);

    /* 成功：计数归零，回到正常间隔 */
    fail = false;
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(scheduler.getState().rules.demo.failures).toBe(0);
    expect(scheduler.getState().rules.demo.nextAt).toBe(clock.now + 10_000);
  });

  it('退避受 backoffMaxSec 夹取，不会无限翻倍', async () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 10 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: { ...POLICY, autoUpdateFailureBackoffMaxSec: 30 },
      fetchVersion: async () => ({ ok: false, status: 500 }),
    });
    scheduler.start();
    for (let i = 0; i < 5; i += 1) {
      clock.now = scheduler.getState().rules.demo.nextAt;
      await scheduler.tick();
    }
    const state = scheduler.getState().rules.demo;
    /* 10 * 2^2 = 40 > 30，被上限夹到 30 秒后不再增长。 */
    expect(state.nextAt - clock.now).toBe(30_000);
  });
});

describe('自动更新调度器：生命周期', () => {
  it('dispose 后任何入口都不再发请求', async () => {
    const clock = makeClock();
    const fetchVersion = vi.fn();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion, policy: POLICY });
    scheduler.start();
    scheduler.dispose();
    clock.now += 10_000_000;
    await scheduler.tick();
    expect(fetchVersion).not.toHaveBeenCalled();
    expect(scheduler.getState().disposed).toBe(true);
  });

  it('getState 暴露 per-rule 四字段，供 UI 与断言共用', () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({ settings, clock, fetchVersion: async () => ({ ok: true }), policy: POLICY });
    scheduler.start();
    expect(Object.keys(scheduler.getState().rules.demo).sort()).toEqual(
      ['failures', 'lastAt', 'nextAt', 'rateLimitedUntil'].sort(),
    );
  });

  it('规则被删除后状态与 ETag 缓存一并清空（不留幽灵条目）', async () => {
    const clock = makeClock();
    const seen = [];
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 5 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async (req) => {
        seen.push(req.etag);
        return { ok: true, notModified: true, etag: 'W/"old"' };
      },
    });
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(seen).toEqual(['']);

    /* 删除规则后重新加回：不得复用旧 ETag（否则会把「旧内容」当成当前内容）。 */
    delete settings.gitAutoUpdateRules.demo;
    await scheduler.tick();
    expect(scheduler.getState().rules).toEqual({});

    settings.gitAutoUpdateRules.demo = { mode: 'auto', intervalSec: 5 };
    scheduler.start();
    clock.now = scheduler.getState().rules.demo.nextAt;
    await scheduler.tick();
    expect(seen).toEqual(['', '']);
  });

  it('未传 policy 覆盖时保留用户 settings 里的策略项，不被默认值反向覆盖', () => {
    const clock = makeClock();
    const settings = {
      extAutoToolsOn: true,
      autoUpdateMinIntervalSec: 60,
      autoUpdateDefaultIntervalSec: 120,
      gitAutoUpdateRules: { demo: { mode: 'auto', intervalSec: 120 } },
    };
    const scheduler = makeScheduler({
      settings,
      clock,
      fetchVersion: async () => ({ ok: true }),
      policy: undefined,
    });
    scheduler.start();
    const deltaMs = scheduler.getState().rules.demo.nextAt - clock.now;
    expect(deltaMs).toBe(120 * 1000);
  });

  it('tick 运行中途调用 stop() 后立即停手，不再写回状态或拉取后续规则', async () => {
    const clock = makeClock();
    const called = [];
    const settings = {
      extAutoToolsOn: true,
      gitAutoUpdateRules: {
        first: { mode: 'auto', intervalSec: 5 },
        second: { mode: 'auto', intervalSec: 5 },
      },
    };
    let scheduler;
    scheduler = makeScheduler({
      settings,
      clock,
      policy: POLICY,
      fetchVersion: async (req) => {
        called.push(req.name);
        scheduler.stop();
        return { ok: true, notModified: true };
      },
    });
    scheduler.start();
    clock.now += 10_000;
    await scheduler.tick();
    expect(called).toEqual(['first']);
    expect(scheduler.getState().rules.first.lastAt).toBe(0);
    expect(scheduler.getState().rules.second.lastAt).toBe(0);
  });
});

describe('自动更新调度器：纯函数', () => {
  it('策略默认值与 settings-panel 现状对齐', () => {
    const policy = normalizeAutoUpdatePolicy({});
    expect(policy.min).toBe(DEFAULT_AUTO_UPDATE_POLICY.autoUpdateMinIntervalSec);
    expect(policy.fallback).toBe(DEFAULT_AUTO_UPDATE_POLICY.autoUpdateDefaultIntervalSec);
    expect(policy.backoff).toBe(DEFAULT_AUTO_UPDATE_POLICY.autoUpdateFailureBackoff);
    expect(policy.backoffMaxSec).toBe(DEFAULT_AUTO_UPDATE_POLICY.autoUpdateFailureBackoffMaxSec);
  });

  it('backoffDelaySec 按 base*backoff^n 且受上限夹取', () => {
    const policy = normalizeAutoUpdatePolicy({ autoUpdateMinIntervalSec: 1, autoUpdateFailureBackoffMaxSec: 100 });
    expect(backoffDelaySec(10, 0, policy)).toBe(10);
    expect(backoffDelaySec(10, 2, policy)).toBe(40);
    expect(backoffDelaySec(10, 10, policy)).toBe(100);
  });

  it('rateLimitWaitMs 取 retryAfter 与 reset 的较大值，无信息返回 null', () => {
    expect(rateLimitWaitMs({ retryAfterMs: 1000, rateLimitResetMs: 500 }, 0)).toBe(1000);
    expect(rateLimitWaitMs({ retryAfterMs: 100 }, 0)).toBe(100);
    expect(rateLimitWaitMs({ ok: true }, 0)).toBeNull();
    expect(rateLimitWaitMs(null, 0)).toBeNull();
  });
});

describe('Git 远端：限流与条件请求纯逻辑', () => {
  it('readResponseHeader 兼容 Headers / Map / 普通对象 / 键值数组', () => {
    expect(readResponseHeader(new Headers({ 'Retry-After': '7' }), 'retry-after')).toBe('7');
    expect(readResponseHeader(new Map([['retry-after', '9']]), 'retry-after')).toBe('9');
    expect(readResponseHeader({ 'Retry-After': '11' }, 'retry-after')).toBe('11');
    expect(readResponseHeader([['Retry-After', '13']], 'retry-after')).toBe('13');
    expect(readResponseHeader(null, 'retry-after')).toBe('');
  });

  it('parseRetryAfter 支持秒数与 HTTP-date，非法值返回 null', () => {
    const now = Date.parse('2026-12-06T00:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('0', now)).toBe(0);
    expect(parseRetryAfter('Sat, 06 Dec 2026 00:02:00 GMT', now)).toBe(120_000);
    expect(parseRetryAfter('', now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });

  it('parseRateLimitReset 按 epoch 秒解析，并兼容毫秒', () => {
    const now = 1_700_000_000_000;
    expect(parseRateLimitReset(String(1_700_000_060), now)).toBe(60_000);
    expect(parseRateLimitReset(String(now + 60_000), now)).toBe(60_000);
    expect(parseRateLimitReset('', now)).toBeNull();
    expect(parseRateLimitReset('not-a-number', now)).toBeNull();
  });

  it('parseRateLimitHeaders 缺项一律 null，不伪造 0', () => {
    const parsed = parseRateLimitHeaders(new Map([['x-ratelimit-remaining', '0']]), 0);
    expect(parsed.rateLimitRemaining).toBe(0);
    expect(parsed.retryAfterMs).toBeNull();
    expect(parsed.rateLimitResetMs).toBeNull();
  });

  it('classifyHttpError 区分限流与权限不足', () => {
    const limits = new Map([['x-ratelimit-remaining', '0'], ['x-ratelimit-reset', '1700000060']]);
    expect(classifyHttpError(403, limits, 1_700_000_000_000).reason).toBe('rate-limited');
    expect(classifyHttpError(403, null).reason).toBe('forbidden');
    expect(classifyHttpError(429, null).reason).toBe('rate-limited');
    expect(classifyHttpError(401, null).reason).toBe('unauthorized');
    expect(classifyHttpError(404, null).reason).toBe('not-found');
    expect(classifyHttpError(304, null).reason).toBe('not-modified');
  });

  it('describeGitError 能区分「等 N 秒」与「权限不足」，并给出 i18n key', () => {
    const wait = describeGitError(403, new Map([['retry-after', '90']]), 0);
    expect(wait.reason).toBe('rate-limited');
    expect(wait.seconds).toBe(90);
    expect(wait.messageKey).toBe('git.err.rateLimitedWait');
    expect(wait.messageParams).toMatchObject({ seconds: 90, status: 403 });
    expect(wait.message).toContain('90');

    const denied = describeGitError(403, null, 0);
    expect(denied.reason).toBe('forbidden');
    expect(denied.messageKey).toBe('git.err.forbidden');
    expect(denied.message).not.toBe(wait.message);

    const noWaitInfo = describeGitError(429, null, 0);
    expect(noWaitInfo.messageKey).toBe('git.err.rateLimited');
  });
});

describe('Git 远端：ETag / 304 / knownSha / testAccount 二级校验', () => {
  const repo = (u) => parseRepoUrl(u);

  function mockFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method, headers: init.headers });
      return handler(url, init);
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }

  it('readFile 带 etag 发 If-None-Match；304 返回 notModified 且不算失败', async () => {
    const f = mockFetch(() => new Response(null, { status: 304, headers: { ETag: 'W/"abc"' } }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.rawFile(repo('https://github.com/o/r'), 'main', 'manifest.json', null, {
      etag: 'W/"abc"',
    });
    expect(res).toMatchObject({ ok: true, notModified: true, status: 304, etag: 'W/"abc"' });
    expect(f.calls[0].headers['If-None-Match']).toBe('W/"abc"');
  });

  it('304 不消耗重试：readFile 只发一次请求就返回', async () => {
    const f = mockFetch(() => new Response(null, { status: 304 }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.rawFile(repo('https://github.com/o/r'), 'main', 'manifest.json', {
      site: 'github',
      secret: 't',
    }, { etag: 'W/"1"' });
    expect(res.notModified).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('remoteManifest 提供 knownSha 且 sha 未变 ⇒ 完全不拉 manifest', async () => {
    const f = mockFetch(() => new Response(JSON.stringify([{ sha: 'abcdef1234567890' }]), { status: 200 }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.remoteManifest(repo('https://github.com/o/r'), 'main', null, null, {
      knownSha: 'abcdef123456',
    });
    expect(res).toMatchObject({ ok: true, notModified: true });
    expect(res.text).toBe('');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toContain('/commits?');
    expect(f.calls[0].url).not.toContain('contents');
  });

  it('remoteManifest 提供 knownSha 但 sha 变了 ⇒ 继续拉 manifest', async () => {
    const f = mockFetch((url) => {
      if (url.includes('/commits?')) {
        return new Response(JSON.stringify([{ sha: 'ffff000011112222' }]), { status: 200 });
      }
      return new Response('{"version":"2.0.0"}', { status: 200 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.remoteManifest(repo('https://github.com/o/r'), 'main', null, null, {
      knownSha: 'abcdef123456',
    });
    expect(res.ok).toBe(true);
    expect(res.notModified).toBeUndefined();
    expect(res.text).toBe('{"version":"2.0.0"}');
    expect(f.calls.length).toBeGreaterThan(1);
  });

  it('remoteManifest 不带 options 时行为与历史一致（向后兼容）', async () => {
    const f = mockFetch(() => new Response('{"version":"1.0.0"}', { status: 200 }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.remoteManifest(repo('https://github.com/o/r'), 'main', null);
    expect(res).toMatchObject({ ok: true, text: '{"version":"1.0.0"}', usedFile: 'manifest.json' });
    expect(f.calls).toHaveLength(1);
  });

  it('testAccount 不传 repo 时保持旧行为（只验 /user）', async () => {
    const f = mockFetch(() => new Response('{"login":"alice"}', { status: 200 }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.testAccount({ site: 'github', secret: 't', host: 'github.com' });
    expect(res).toMatchObject({ ok: true, login: 'alice' });
    expect(f.calls).toHaveLength(1);
  });

  it('testAccount 传 repo ⇒ 追加仓库信息与最小读内容两级校验', async () => {
    const f = mockFetch((url) => {
      if (url.endsWith('/user')) return new Response('{"login":"alice"}', { status: 200 });
      if (url.includes('/contents')) return new Response('[]', { status: 200 });
      return new Response('{"private":true}', { status: 200 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.testAccount(
      { site: 'github', secret: 't', host: 'github.com' },
      repo('https://github.com/o/r'),
    );
    expect(res).toMatchObject({ ok: true, login: 'alice', readable: true });
    expect(f.calls).toHaveLength(3);
  });

  it('testAccount 二级校验把 403 映射为「权限不足」而不是通过', async () => {
    const f = mockFetch((url) => {
      if (url.endsWith('/user')) return new Response('{"login":"alice"}', { status: 200 });
      return new Response('{}', { status: 403 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.testAccount(
      { site: 'github', secret: 't', host: 'github.com' },
      repo('https://github.com/o/r'),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('forbidden');
    expect(res.stage).toBe('repo');
    expect(res.messageKey).toBe('git.err.forbidden');
  });

  it('testAccount 二级校验把 404 映射为「不存在或私有」', async () => {
    const f = mockFetch((url) => {
      if (url.endsWith('/user')) return new Response('{"login":"alice"}', { status: 200 });
      return new Response('{}', { status: 404 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.testAccount(
      { site: 'github', secret: 't', host: 'github.com' },
      repo('https://github.com/o/private'),
    );
    expect(res.reason).toBe('not-found');
    expect(res.messageKey).toBe('git.err.notFoundOrPrivate');
  });

  it('remoteManifest 的 sha 探测失败但 manifest 可达 ⇒ 仍返回 manifest（省流不能反噬）', async () => {
    const f = mockFetch((url) => {
      if (url.includes('/commits?')) return new Response('{}', { status: 500 });
      return new Response('{"version":"3.0.0"}', { status: 200 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.remoteManifest(repo('https://github.com/o/r'), 'main', null, null, {
      knownSha: 'abcdef123456',
    });
    expect(res.ok).toBe(true);
    expect(res.text).toBe('{"version":"3.0.0"}');
  });

  it('remoteManifest 的 sha 探测遇到限流 ⇒ 本轮直接停止，不再拉 manifest', async () => {
    const f = mockFetch(() => new Response('{}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000060' },
    }));
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.remoteManifest(repo('https://github.com/o/r'), 'main', null, null, {
      knownSha: 'abcdef123456',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('rate-limited');
    expect(f.calls).toHaveLength(1);
  });

  it('403 但无限流头（真权限不足）⇒ 分类为 forbidden 并回落到 raw 通道', async () => {
    const f = mockFetch((url) => {
      if (new URL(url).hostname === 'raw.githubusercontent.com') return new Response('from-raw', { status: 200 });
      return new Response('{}', { status: 403 });
    });
    const remote = createGitRemote({ fetchImpl: f });
    const res = await remote.rawFile(repo('https://github.com/o/r'), 'main', 'manifest.json', {
      site: 'github',
      secret: 't',
    });
    expect(res.ok).toBe(true);
    expect(res.via).toBe('raw');
    expect(res.text).toBe('from-raw');
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0].url).toContain('/contents/');
  });
});
