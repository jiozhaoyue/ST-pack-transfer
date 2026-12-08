/**
 * 异步控制工具 —— **唯一真源**（纯逻辑，零 DOM、零 IO，浏览器与 Node 同构）。
 *
 * 存在原因（2026-12-08 去重归一）：`withTimeout` 在本仓曾有四份实现：
 *   · `src/core/repo-files.js`（fetch + AbortSignal 版本）
 *   · `src/ui/chat-store-bridge.js`（Promise 竞速版本）
 *   · `src/ui/lan-transfer-panel.js`（带 label 的版本）
 *   · `src/ui/storage-inspector-browser.js`（带 fallback 的版本）
 * 四份的**超时语义互不一致**：有的 reject、有的返回 fallback、有的只 abort 不 settle。
 * 同一件事在不同面板表现不同，排查时无法形成结论。现统一到本模块：
 *
 * - `withTimeout(promise, ms, options)`：Promise 竞速，**保证 settle**（超时必拒绝）。
 * - `withTimeoutValue(promise, ms, fallback, options)`：超时返回 fallback 而不是抛错，
 *   供「读不到就显示未提供」这类既有语义（G-34 不假 0）。
 * - `fetchWithTimeout(fetchImpl, url, init, timeoutMs)`：带 AbortSignal 的 fetch，
 *   **超时主动 abort 底层请求**（只竞速不 abort 会让请求挂在后台继续吃配额）。
 *
 * 纪律：`timeoutMs <= 0` 表示不设界（直接透传），调用方必须显式选择，不默认无限。
 */

/** 超时错误：稳定的 name / code，供上层区分「超时」与「真实失败」。 */
export function createTimeoutError(message = '操作超时', timeoutMs = 0) {
  const err = new Error(message);
  err.name = 'TimeoutError';
  err.code = 'TIMEOUT';
  err.timeoutMs = Number(timeoutMs) || 0;
  return err;
}

/**
 * Promise 竞速超时：超时**必拒绝**（不会既有结果又抛错）。
 *
 * @template T
 * @param {Promise<T>|((signal: AbortSignal) => Promise<T>)} task Promise 或接收 signal 的工厂
 * @param {number} ms 超时毫秒；`<= 0` 表示不设界
 * @param {{message?: string, signal?: AbortSignal}} [options]
 *   - `message`：超时错误文案（默认「操作超时」）；
 *   - `signal`：外部取消信号，触发时立即中止并抛 AbortError。
 * @returns {Promise<T>}
 */
export function withTimeout(task, ms, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const limit = Number(ms);
  const settleTask = typeof task === 'function'
    ? (controller) => task(controller.signal)
    : () => task;

  if (!Number.isFinite(limit) || limit <= 0) {
    // 不设界：仍然尊重外部 signal（调用方明确要求的取消不能被忽略）。
    return Promise.resolve().then(() => settleTask(null));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let controller = null;
    const external = opts.signal || null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      external?.removeEventListener?.('abort', onExternalAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const onExternalAbort = () => {
      try { controller?.abort(); } catch { /* 已中止 */ }
      finish(reject, new DOMException('操作已被中止', 'AbortError'));
    };

    if (external?.aborted) {
      onExternalAbort();
      return;
    }
    external?.addEventListener?.('abort', onExternalAbort, { once: true });

    if (typeof task === 'function') {
      controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    }

    timer = setTimeout(() => {
      timer = null;
      try { controller?.abort(); } catch { /* 已中止 */ }
      finish(reject, createTimeoutError(opts.message || '操作超时', limit));
    }, limit);

    Promise.resolve()
      .then(() => settleTask(controller))
      .then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      );
  });
}

/**
 * 带兜底值的超时：超时/失败返回 `fallback`，不抛错。
 *
 * 用于「读不到就显示未提供」的既有语义（配额、体积、宿主能力探测）。
 * ⚠️ 兜底不得用于冒充成功：调用方必须把 `fallback` 呈现为「未提供」而不是 0。
 *
 * @template T
 * @param {Promise<T>} task
 * @param {number} ms
 * @param {T} fallback
 * @param {{message?: string, signal?: AbortSignal}} [options]
 * @returns {Promise<T>}
 */
export function withTimeoutValue(task, ms, fallback, options = {}) {
  return withTimeout(task, ms, options).catch(() => fallback);
}

/**
 * 带超时的 fetch：超时**主动 abort 底层请求**。
 *
 * 为什么不能只用 `withTimeout(fetch(...))`：竞速超时只让上层拿到错误，
 * 底层 fetch 仍在跑，手机弱网下会持续占用连接与流量（实测后台堆积）。
 *
 * @param {Function} fetchImpl
 * @param {string} url
 * @param {object} [init] 透传给 fetch 的 init（其中的 signal 会与超时信号合并）
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<Response>}
 */
export function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = 15000) {
  if (typeof fetchImpl !== 'function') {
    return Promise.reject(new TypeError('fetchWithTimeout: fetchImpl 必须是函数'));
  }
  const limit = Number(timeoutMs);
  const base = init && typeof init === 'object' ? init : {};
  if (!Number.isFinite(limit) || limit <= 0) return fetchImpl(url, base);

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const external = base.signal || null;
  const onExternalAbort = () => {
    try { controller?.abort(); } catch { /* 已中止 */ }
  };
  if (external?.aborted) onExternalAbort();
  else external?.addEventListener?.('abort', onExternalAbort, { once: true });

  let timer = null;
  let timedOut = false;
  const armed = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller?.abort(); } catch { /* 已中止 */ }
      reject(createTimeoutError(`请求超时（${limit} ms）`, limit));
    }, limit);
  });

  const request = fetchImpl(url, { ...base, signal: controller ? controller.signal : base.signal });
  return Promise.race([request, armed])
    .catch((err) => {
      // fetch 因 abort 抛 AbortError 时，如果确实是超时触发的，改报超时（否则上层无法区分用户取消）。
      if (timedOut) throw createTimeoutError(`请求超时（${limit} ms）`, limit);
      throw err;
    })
    .finally(() => {
      if (timer) { clearTimeout(timer); timer = null; }
      external?.removeEventListener?.('abort', onExternalAbort);
    });
}
