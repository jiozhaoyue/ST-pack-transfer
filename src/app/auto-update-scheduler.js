/**
 * 逐扩展自动更新调度器（纯逻辑，依赖全注入）。
 *
 * 为什么从 `workbench-view.js` 抽出来（审计 D.3 缺口 5）：
 * - 原实现寄居在 9400 行的视图文件里，无导出 ⇒ 无法单测、无法被非 UI 入口复用；
 * - 依赖 `state` / `nativeToast` / `updateInstalledExtension` ⇒ 逻辑与渲染耦合。
 *
 * 本文件只做「什么时候该检查、检查结果怎么改下次时间」，不碰 DOM、不 import `src/ui/*`：
 * 所有副作用（读设置、落盘、拉版本、装更新、通知、定时器）都由调用方注入，
 * 因此测试里可以零真实等待、零真实网络。
 *
 * 四条审计缺口的落点：
 * - 缺口 4（P0）总开关幽灵跑：`readSwitch()` 在所有入口第一行执行，关即停并清状态。
 * - 缺口 1 无缓存验证：`fetchVersion({knownSha, etag, signal})`，`notModified` 视成功。
 * - 缺口 2 限流盲退避：`retryAfterMs` / `rateLimitResetMs` 直接把下次时间跳到该时刻。
 * - 缺口 3 刷新全量风暴：`lastAt` 经 `loadSettings` 读回、经 `persistLastAt` 落盘。
 */

/** 策略默认值：与 `settings-panel.js` 的 `SETTINGS_DEFAULTS` 逐项对齐。 */
export const DEFAULT_AUTO_UPDATE_POLICY = Object.freeze({
  autoUpdateMinIntervalSec: 5,
  autoUpdateMaxIntervalSec: 86400,
  autoUpdateDefaultIntervalSec: 300,
  autoUpdateFailureBackoff: 2,
  autoUpdateFailureBackoffMaxSec: 3600,
});

function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 把任意输入夹到 [min, max]；非法值用 fallback。 */
function clampNumber(value, min, max, fallback) {
  const n = toFiniteNumber(value, fallback);
  const lo = toFiniteNumber(min, n);
  const hi = toFiniteNumber(max, lo);
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 归一调度策略（秒）。字段名与 `settings-panel.js` 的三个 `autoUpdate*` 函数保持一致，
 * 但**不 import UI 层**：本模块在 `src/app/`，UI 反过来依赖它。
 */
export function normalizeAutoUpdatePolicy(source = {}) {
  const s = source && typeof source === 'object' ? source : {};
  const d = DEFAULT_AUTO_UPDATE_POLICY;
  const min = Math.round(clampNumber(s.autoUpdateMinIntervalSec, 1, 86400, d.autoUpdateMinIntervalSec));
  const max = Math.round(clampNumber(s.autoUpdateMaxIntervalSec, min, 604800, d.autoUpdateMaxIntervalSec));
  const fallback = Math.round(clampNumber(s.autoUpdateDefaultIntervalSec, min, max, d.autoUpdateDefaultIntervalSec));
  return {
    min,
    max,
    fallback,
    backoff: clampNumber(s.autoUpdateFailureBackoff, 1, 10, d.autoUpdateFailureBackoff),
    backoffMaxSec: Math.round(clampNumber(s.autoUpdateFailureBackoffMaxSec, min, 604800, d.autoUpdateFailureBackoffMaxSec)),
    notifyTimeoutSec: Math.round(clampNumber(s.autoUpdateNotifyTimeoutSec, 1, 86400, 8)),
  };
}

/** 单条规则的间隔夹取：与 `settings-panel.js:normalizeUpdateInterval` 同义。 */
export function normalizeRuleInterval(value, policy) {
  return Math.round(clampNumber(value, policy.min, policy.max, policy.fallback));
}

/**
 * 第 N 次失败后的等待秒数：`min(backoffMax, base × backoff^N)`。
 * failures=0 时退化为正常间隔，所以成功/无变化只要把计数归零即可。
 */
export function backoffDelaySec(baseSec, failures, policy) {
  const base = normalizeRuleInterval(baseSec, policy);
  const exponent = Math.max(0, toFiniteNumber(failures, 0));
  return Math.min(policy.backoffMaxSec, Math.round(base * Math.pow(policy.backoff, exponent)));
}

/** 从限流线索里取「该等到什么时候」；无信息返回 null（不猜）。 */
export function rateLimitWaitMs(result, nowMs) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [result.retryAfterMs, result.rateLimitResetMs]
    .map((v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null))
    .filter((v) => v !== null);
  if (!candidates.length) return null;
  const wait = Math.max(...candidates);
  /* 0 表示「已可重试」，不是「等到现在」，交给正常间隔兜底。 */
  return wait > 0 ? wait : null;
}

/**
 * 创建调度器。
 *
 * @param {object} deps 依赖（全部可注入；未给时用 globalThis 兜底）
 * @param {Function} deps.loadSettings 读设置：返回 `{extAutoToolsOn, gitAutoUpdateRules, ...policy}`
 * @param {Function} [deps.persistLastAt] `(ruleName, atMs) => void|Promise`，落盘 lastAt
 * @param {Function} [deps.fetchVersion] `({name, rule, knownSha, etag, signal}) => Promise<result>`
 * @param {Function} [deps.resolveRepo] `(name, rule) => ({url, ref, account})`，缺 URL 即跳过
 * @param {Function} [deps.applyUpdate] `({name, rule, remoteVersion, localVersion}) => Promise<boolean|object>`
 * @param {Function} [deps.notify] `({name, rule, remoteVersion, localVersion}) => void`
 * @param {Function} [deps.notifyWait] `(ms, {name, rule}) => Promise<boolean>`：返回 true 表示用户取消
 * @param {Function} [deps.onState] `(state) => void` 状态变更观测（UI 渲染用）
 * @param {Function} [deps.now] `() => epochMs`
 * @param {Function} [deps.setTimer] `(fn, ms) => handle`
 * @param {Function} [deps.clearTimer] `(handle) => void`
 * @param {object} [deps.policy] 策略覆盖（优先于 loadSettings 里的同名字段）
 * @param {Function} [deps.compareVersions] 版本比较（默认 `a>b?:1`）
 * @param {(file:string)=>string} [deps.parseVersion] 从文本取版本号
 * @returns {object} `{ start, stop, schedule, tick, dispose, getState }`
 */
export function createAutoUpdateScheduler({
  loadSettings = () => globalThis.__autoUpdateSettings || {},
  persistLastAt = null,
  fetchVersion = null,
  resolveRepo = null,
  applyUpdate = null,
  notify = null,
  notifyWait = null,
  onState = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => { if (h) clearTimeout(h); },
  policy = null,
  compareVersions = null,
  parseVersion = null,
} = {}) {
  /** 每个规则的内存状态：`{lastAt, nextAt, failures, rateLimitedUntil}`。 */
  const states = new Map();
  let timer = 0;
  let stopped = true;
  let running = false;
  let disposed = false;
  /** 总开关最近一次判定（null = 还没读过）。`getState()` 对外暴露，便于断言「关了就真关」。 */
  let enabled = null;
  /* 省流缓存：`{sha, etag}` 按规则名保存，避免每次 tick 重复拉同一份 manifest。 */
  const cache = new Map();

  const nowOf = () => toFiniteNumber(now(), Date.now());

  function settingsOf() {
    try {
      const s = loadSettings();
      return s && typeof s === 'object' ? s : {};
    } catch {
      /* 读设置失败按「关」处理：宁可不跑，也不在未知状态下发请求。 */
      return { extAutoToolsOn: false };
    }
  }

  function policyOf(settings) {
    /* 先合并原始配置再归一：旧实现先把空 policy 归一成全套默认值再覆盖 settings，
       导致用户设置的 min/max/fallback/backoff 全部被默认值静默覆盖。 */
    return normalizeAutoUpdatePolicy({
      ...(settings && typeof settings === 'object' ? settings : {}),
      ...(policy && typeof policy === 'object' ? policy : {}),
    });
  }

  function rulesOf(settings) {
    const rules = settings.gitAutoUpdateRules;
    return rules && typeof rules === 'object' && !Array.isArray(rules) ? rules : {};
  }

  function compare(a, b) {
    if (typeof compareVersions === 'function') return toFiniteNumber(compareVersions(a, b), 0);
    const pa = String(a || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i += 1) {
      const x = pa[i] || 0;
      const y = pb[i] || 0;
      if (x > y) return 1;
      if (x < y) return -1;
    }
    return 0;
  }

  function versionOf(value) {
    if (typeof parseVersion === 'function') return String(parseVersion(value) || '');
    if (value && typeof value === 'object') return String(value.version || '');
    try {
      const parsed = JSON.parse(String(value || ''));
      return String(parsed?.version || '');
    } catch {
      return '';
    }
  }

  function emitState() {
    if (typeof onState !== 'function') return;
    try {
      onState(getState());
    } catch {
      /* 渲染回调抛错不得打断调度（否则一次 UI 异常就永久停摆）。 */
    }
  }

  /** 清空全部内存状态：关闭总开关时调用，保证「关了就真的什么都没留下」。 */
  function resetState() {
    states.clear();
    cache.clear();
  }

  /**
   * 首行总开关（审计缺口 4：P0）。
   * 返回 true 表示「允许继续」；返回 false 时已经停表、清态、置 stopped。
   */
  function readSwitch() {
    const settings = settingsOf();
    if (settings.extAutoToolsOn === true) { enabled = true; return { allowed: true, settings }; }
    enabled = false;
    timerOff(true);
    resetState();
    stopped = true;
    emitState();
    return { allowed: false, settings };
  }

  /**
   * 停表。`force` 用于总开关关闭：即使当前没有句柄也要真的调一次 `clearTimer`，
   * 保证「关了就停」对外可观测（注入的 clearTimer 可能是 mock，不能靠 truthy 判断）。
   */
  function timerOff(force = false) {
    if (timer || force) {
      try { clearTimer(timer); } catch { /* 注入的 clearTimer 抛错不阻塞停表 */ }
      timer = 0;
    }
  }

  /**
   * 从设置读回 lastAt（缺口 3）：刷新后不会把 lastAt 当 0 再全量跑一轮。
   *
   * 只在**首次**观察到该规则时用持久化值播种；之后以内存为准。
   * 若每次 tick 都用设置里的旧值覆盖内存，`persistLastAt` 一旦是异步落盘，
   * 下一轮就会被旧值拽回去，表现为「永远差一点到点、永远不检查」。
   */
  function seedFromSettings(settings) {
    const rules = rulesOf(settings);
    for (const [name, rule] of Object.entries(rules)) {
      if (!name || !rule || typeof rule !== 'object') continue;
      if (states.has(name)) continue;
      const persisted = toFiniteNumber(rule.lastAt, 0);
      states.set(name, {
        lastAt: persisted > 0 ? persisted : 0,
        nextAt: 0,
        failures: 0,
        rateLimitedUntil: 0,
      });
    }
    /* 规则被删掉的，状态与省流缓存一并丢弃：不留下幽灵条目，也不复用旧 ETag。 */
    for (const name of [...states.keys()]) {
      if (!rules[name]) states.delete(name);
    }
    for (const name of [...cache.keys()]) {
      if (!rules[name]) cache.delete(name);
    }
  }

  /** 记录一次「下一次该检查的时刻」，同时落盘 lastAt。 */
  function scheduleNext(name, nextAt, lastAt) {
    const stateNext = states.get(name);
    if (stateNext) stateNext.nextAt = nextAt;
    if (typeof persistLastAt === 'function' && lastAt > 0) {
      try {
        const out = persistLastAt(name, lastAt);
        if (out && typeof out.catch === 'function') out.catch(() => {});
      } catch {
        /* 落盘失败不得让整轮调度崩掉；下一次 tick 仍会按内存值继续。 */
      }
    }
  }

  /** 计算该规则下一次应检查的绝对时刻。 */
  function computeNextAt(name, rule, settings, fromMs) {
    const policyNow = policyOf(settings);
    const state = states.get(name) || { lastAt: 0, failures: 0, rateLimitedUntil: 0 };
    const baseSec = normalizeRuleInterval(rule?.intervalSec, policyNow);
    const delaySec = backoffDelaySec(baseSec, state.failures || 0, policyNow);
    let nextAt = fromMs + delaySec * 1000;
    /* 限流（缺口 2）：直接跳到重置时刻，而不是 5→10→20 十次翻倍盲等。
       目标时刻超过上限就取上限，但 `rateLimitedUntil` 保留真实值供 UI 复核。 */
    const limitMs = toFiniteNumber(state.rateLimitedUntil, 0);
    if (limitMs > fromMs) {
      const capped = Math.min(limitMs, fromMs + policyNow.backoffMaxSec * 1000);
      nextAt = Math.max(nextAt, capped);
    }
    return nextAt;
  }

  /** 为「到点检测」提供下一次最早的触发时刻（不含规则则返回 Infinity）。 */
  function earliestNextAt(settings) {
    const rules = rulesOf(settings);
    let earliest = Infinity;
    for (const [name, rule] of Object.entries(rules)) {
      if (!name || !rule || typeof rule !== 'object') continue;
      const state = states.get(name) || { lastAt: 0, failures: 0, rateLimitedUntil: 0 };
      const at = state.nextAt > 0
        ? state.nextAt
        : computeNextAt(name, rule, settings, toFiniteNumber(state.lastAt, 0));
      if (at < earliest) earliest = at;
    }
    return earliest;
  }

  /**
   * 打开定时器。只有「已到点或即将到点」的规则才会唤醒一次 tick；
   * 全部规则都还远时按最早时刻一次性排到，避免无意义的 60 秒空转。
   */
  function arm(settings) {
    if (disposed) return;
    const policyNow = policyOf(settings);
    const rules = rulesOf(settings);
    if (!Object.keys(rules).length) { timerOff(); return; }
    const at = earliestNextAt(settings);
    if (!Number.isFinite(at)) { timerOff(); return; }
    const wait = Math.max(policyNow.min * 1000, at - nowOf());
    timerOff();
    timer = setTimer(() => {
      timer = 0;
      void tick();
    }, wait);
  }

  /** 停表（不清状态）：用于 `stop()`。 */
  function stop() {
    timerOff();
    stopped = true;
    emitState();
  }

  /** 打开定时器之前的总开关检查（缺口 4 的「关即停」）统一走 `readSwitch`。 */

  /** 供 UI / 测试断言：逐规则的可复核状态。 */
  function getState() {
    const rules = {};
    for (const [name, state] of states.entries()) {
      rules[name] = {
        lastAt: toFiniteNumber(state.lastAt, 0),
        nextAt: toFiniteNumber(state.nextAt, 0),
        failures: toFiniteNumber(state.failures, 0),
        rateLimitedUntil: toFiniteNumber(state.rateLimitedUntil, 0),
      };
    }
    return {
      stopped,
      running,
      disposed,
      timer: Boolean(timer),
      /** 总开关最近一次判定（true/false；从未读过为 null）。 */
      enabled: enabled === null ? null : enabled === true,
      rules,
    };
  }

  /**
   * 启动：首行查总开关，关则一次请求都不发。
   *
   * nextAt 一律由**持久化的 lastAt** 推出（审计缺口 3）：
   * 刷新后 `lastAt=120s前` ⇒ 下一次在 `lastAt + interval`，不会退化成「立刻全量检查一轮」。
   * `lastAt=0`（老数据/新规则）才按「现在起算一个正常间隔」，同样不立即发请求。
   */
  function start() {
    if (readSwitch().allowed !== true) return getState();
    if (disposed) return getState();
    const settings = settingsOf();
    seedFromSettings(settings);
    const policyNow = policyOf(settings);
    const nowMs = nowOf();
    for (const [name, rule] of Object.entries(rulesOf(settings))) {
      if (!name || !rule || typeof rule !== 'object') continue;
      const state = states.get(name);
      /* nextAt 只补未设值的情况：重复 start() 不得把已排好的时刻踩回去。 */
      if (!toFiniteNumber(state?.nextAt, 0)) {
        const persisted = toFiniteNumber(state?.lastAt, 0);
        const origin = persisted > 0 ? persisted : nowMs;
        state.nextAt = computeNextAt(name, rule, settings, origin);
      }
      state.intervalSec = normalizeRuleInterval(rule.intervalSec, policyNow);
    }
    stopped = false;
    arm(settings);
    emitState();
    return getState();
  }

  /** 排下一次（`start()` 已排过时也允许显式调用，用于设置变更后重排）。 */
  function schedule() {
    if (readSwitch().allowed !== true) return getState();
    const settings = settingsOf();
    seedFromSettings(settings);
    if (stopped) return getState();
    arm(settings);
    emitState();
    return getState();
  }

  /**
   * 执行一轮到点检查。
   * 注意：入口第一行就是总开关检查——这是审计缺口 4 的 P0 修复点。
   */
  async function tick() {
    if (readSwitch().allowed !== true) return getState();
    if (disposed) return getState();
    if (running) return getState();
    running = true;
    try {
      const settings = settingsOf();
      const policyNow = policyOf(settings);
      seedFromSettings(settings);
      stopped = false;

      for (const [name, rule] of Object.entries(rulesOf(settings))) {
        if (stopped || disposed || readSwitch().allowed !== true) break;
        if (!name || !rule || typeof rule !== 'object') continue;
        const nowMs = nowOf();
        const state = states.get(name) || { lastAt: 0, nextAt: 0, failures: 0, rateLimitedUntil: 0 };
        states.set(name, state);

        /* 冷启动补排：未设过 nextAt 时按持久化 lastAt 推一个，避免把 lastAt=0 当「立刻到点」。 */
        if (!toFiniteNumber(state.nextAt, 0)) {
          const persisted = toFiniteNumber(state.lastAt, 0);
          state.nextAt = computeNextAt(name, rule, settings, persisted > 0 ? persisted : nowMs);
        }

        /* 未到点：保持原样继续等，不发任何请求。 */
        if (nowMs < state.nextAt) continue;

        const outcome = await runRule(name, rule, settings, policyNow, state, nowMs);
        /* 运行期间若被 stop/dispose/关总开关，立刻停手：不回写状态、不继续拉下一条规则。 */
        if (stopped || disposed || readSwitch().allowed !== true) break;
        state.lastAt = nowMs;
        state.nextAt = outcome.nextAt;
        state.failures = outcome.failures;
        state.rateLimitedUntil = outcome.rateLimitedUntil;
        scheduleNext(name, state.nextAt, nowMs);
        emitState();
      }
      /* 一轮结束再排下一次；排表本身不改 lastAt（那是「检查时刻」，不是「排表时刻」）。 */
      if (!stopped && !disposed && readSwitch().allowed === true) arm(settings);
      return getState();
    } finally {
      running = false;
    }
  }

  /** 单条规则的检查与结果归一。 */
  async function runRule(name, rule, settings, policyNow, state, nowMs) {
    const baseSec = normalizeRuleInterval(rule.intervalSec, policyNow);
    const prevFailures = toFiniteNumber(state.failures, 0);
    const normalNext = () => nowMs + normalizeRuleInterval(rule.intervalSec, policyNow) * 1000;
    /* 失败退避：`min(backoffMax, base × backoff^failures)`，已经是秒数上限。 */
    const failNext = (failures) => nowMs + backoffDelaySec(baseSec, failures, policyNow) * 1000;

    /* 无仓库坐标：不检查、不报错、不消耗退避（规则可能刚建还没绑 URL）。 */
    const repo = typeof resolveRepo === 'function' ? resolveRepo(name, rule) : null;
    if (resolveRepo && !repo) {
      return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
    }
    if (typeof fetchVersion !== 'function') {
      return { nextAt: normalNext(), failures: prevFailures, rateLimitedUntil: state.rateLimitedUntil };
    }

    const cached = cache.get(name) || { sha: '', etag: '' };
    const knownSha = String(rule.knownSha || cached.sha || '');
    const etag = String(rule.etag || cached.etag || '');

    let result;
    try {
      result = await fetchVersion({ name, rule, knownSha, etag, repo });
    } catch (error) {
      result = { ok: false, reason: 'network', error };
    }
    if (result && typeof result === 'object') {
      if (result.sha) { cached.sha = String(result.sha); cache.set(name, cached); }
      if (result.etag) { cached.etag = String(result.etag); cache.set(name, cached); }
    }

    /* 限流优先于其它判定：即使 ok:true 也带着限流线索时不应继续打请求。 */
    const waitMs = rateLimitWaitMs(result, nowMs);
    if (waitMs !== null) {
      const until = nowMs + waitMs;
      const capped = Math.min(until, nowMs + policyNow.backoffMaxSec * 1000);
      return {
        nextAt: capped,
        failures: toFiniteNumber(result?.failures, prevFailures),
        rateLimitedUntil: until,
      };
    }

    if (!result || result.ok !== true) {
      const failures = prevFailures + 1;
      return { nextAt: failNext(failures), failures, rateLimitedUntil: 0 };
    }

    /* 无变化（缺口 1）：视为成功，失败清零，按正常间隔排下一次，不碰 applyUpdate。 */
    if (result.notModified === true) {
      return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
    }

    const localVersion = String(result.localVersion ?? rule.localVersion ?? '');
    const remoteVersion = result.version !== undefined && result.version !== null
      ? String(result.version)
      : versionOf(result.text ?? result.manifest);

    /* 远端版本缺失或未更高：按「无变化」处理（不伪造更新）。 */
    if (!remoteVersion || (localVersion && compare(remoteVersion, localVersion) <= 0)) {
      return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
    }

    const ctx = { name, rule, remoteVersion, localVersion, repo, sha: cached.sha, etag: cached.etag };

    if (rule.mode === 'auto') {
      let updated = false;
      if (typeof applyUpdate === 'function') {
        try {
          const out = await applyUpdate(ctx);
          updated = out === true || (out && typeof out === 'object' && out.ok === true);
        } catch {
          updated = false;
        }
      }
      if (!updated) {
        const failures = prevFailures + 1;
        return { nextAt: failNext(failures), failures, rateLimitedUntil: 0 };
      }
      return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
    }

    /* notify 模式：先提示。只有注入了 `notifyWait`（能拿到「用户是否取消」）才继续装，
       否则就**只通知、不安装**——没有取消窗口就自动装，等于把 notify 偷偷变成 auto。 */
    if (typeof notify === 'function') {
      try { notify(ctx); } catch { /* 提示失败不改变「发现新版本」这一事实 */ }
    }
    let cancelled = typeof notifyWait !== 'function';
    if (typeof notifyWait === 'function') {
      try {
        cancelled = (await notifyWait(policyNow.notifyTimeoutSec * 1000, ctx)) === true;
      } catch {
        /* 等待环节出意外时保守处理：不装（宁可下一轮再提示，也不静默替用户决定）。 */
        cancelled = true;
      }
    }
    if (cancelled) {
      return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
    }
    let updated = false;
    if (typeof applyUpdate === 'function') {
      try {
        const out = await applyUpdate(ctx);
        updated = out === true || (out && typeof out === 'object' && out.ok === true);
      } catch {
        updated = false;
      }
    }
    if (!updated) {
      const failures = prevFailures + 1;
      return { nextAt: failNext(failures), failures, rateLimitedUntil: 0 };
    }
    return { nextAt: normalNext(), failures: 0, rateLimitedUntil: 0 };
  }

  /** 卸载：停表 + 清态，之后任何入口都不再发请求。 */
  function dispose() {
    disposed = true;
    timerOff();
    resetState();
    stopped = true;
    emitState();
  }

  return { start, stop, schedule, tick, dispose, getState };
}
