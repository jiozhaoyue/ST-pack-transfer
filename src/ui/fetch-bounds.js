/**
 * 有界 fetch 封装（超时 + AbortSignal 兜底）
 *
 * 存在原因（L1-MR-7 / 审计 R-01·R-02·R-05）：恢复链路的全部网络 `await` 此前**没有超时、
 * 没有 AbortSignal、没有 destroy 兜底**。宿主或网络一旦挂起，promise 永久 pending，
 * UI 也没有取消入口——用户唯一能做的只有刷新页面。
 *
 * ## 去重归一（2026-12-08，#36 P1-1）
 *
 * 本文件曾自带一份完整的 `setTimeout + Promise.race` 超时竞速实现，与
 * `src/core/async-utils.js` 的 `fetchWithTimeout` **功能重复、语义不同**（两份都自称真源）。
 * 现在超时机制只在 core 实现一次，本文件只保留**UI 侧契约**：
 * - 公开 `TimeoutError` 类（带 `label` / `timeoutMs`，供 UI 给出专属文案）；
 * - `SHORT_FETCH_TIMEOUT_MS` / `DEFAULT_FETCH_TIMEOUT_MS` / `UPLOAD_TIMEOUT_MS` 三个既有常量；
 * - 「超时」与「用户取消」必须抛**不同类型**（core 抛 `TimeoutError` / `AbortError`，
 *   这里翻译成本文件的 `TimeoutError` / 同名 `AbortError`）。
 *
 * 分层：本模块属 `src/ui/`（Web API 允许），`src/core/` 不得导入它。
 */

import { fetchWithTimeout as coreFetchWithTimeout, withTimeout as coreWithTimeout } from '../core/async-utils.js';

/** 超时错误（与用户主动取消的 `AbortError` 区分，便于 UI 给出不同文案）。 */
export class TimeoutError extends Error {
  /**
   * @param {string} message
   * @param {{ label?: string, timeoutMs?: number }} [info]
   */
  constructor(message, { label = '', timeoutMs = 0 } = {}) {
    super(message);
    this.name = 'TimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/** 短请求（凭证 / 用户信息）超时：10 秒。 */
export const SHORT_FETCH_TIMEOUT_MS = 10_000;

/** 一般请求默认超时：2 分钟。长上传请显式传 `timeoutMs: 0` 由 signal 兜底。 */
export const DEFAULT_FETCH_TIMEOUT_MS = 120_000;

/**
 * 大包恢复上传的超时（毫秒）——**唯一调整点**。
 *
 * `0`（默认）= 不设硬超时，仅由「用户取消」与外部 `signal` 兜底。理由（design.md §2.2）：
 * 120MB 包在慢速上行下超过任何固定阈值都属正常，硬超时会打断**正常**恢复。
 *
 * 改为正数即给出硬上限（同时作用于 `host-bridge.js` 的默认值与 `index.js` 的显式传参），
 * 代价是慢速上行的大包可能被误杀——请连同提示文案一并评估。
 */
export const UPLOAD_TIMEOUT_MS = 0;

/**
 * 带超时与外部 signal 兜底的 fetch。
 *
 * `timeoutMs <= 0` 表示不设超时（仅靠 `signal` 兜底）——用于大包上传这类
 * 耗时本就可能超过任何固定阈值的请求。
 * @param {string} url 请求地址
 * @param {RequestInit} [init={}] 原生 fetch 参数
 * @param {object} [opts={}]
 * @param {number} [opts.timeoutMs=DEFAULT_FETCH_TIMEOUT_MS] 超时毫秒；`<= 0` 表示不超时
 * @param {AbortSignal} [opts.signal] 外部取消信号
 * @param {string} [opts.label=''] 出错信息中的操作名（如「获取 CSRF token」）
 * @returns {Promise<Response>}
 * @throws {TimeoutError} 超时
 * @throws {Error} 外部 signal 触发的中止（其 `name` 为 `AbortError`）
 */
export async function fetchWithTimeout(url, init = {}, opts = {}) {
  const {
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    signal: externalSignal,
    label = '',
  } = opts;

  // 外部已取消：立即抛错，不发起请求（core 的 fetchWithTimeout 不做这个前置检查，
  // 它会照发请求再立刻 abort；对「用户已点取消」的语义来说，不发请求才是正确的）。
  if (externalSignal?.aborted) {
    throw makeAbortError(label);
  }

  try {
    // 超时竞速 + 主动 abort 底层请求，唯一实现在 core。
    return await coreFetchWithTimeout(fetch, url, { ...init, signal: externalSignal }, timeoutMs);
  } catch (err) {
    // 把 core 的中性超时错误翻译成 UI 契约（点名操作、带 label 与 timeoutMs）。
    if (err?.name === 'TimeoutError') {
      throw new TimeoutError(
        `${label || '请求'}超时（${Math.round(timeoutMs / 1000)} 秒无响应）`,
        { label, timeoutMs },
      );
    }
    // 外部取消：core 抛 DOMException('AbortError')，这里统一成本文件既有的普通 Error 形态。
    if (err?.name === 'AbortError' && externalSignal?.aborted) {
      throw makeAbortError(label);
    }
    throw err;
  }
}

/**
 * 有界读取响应的 JSON 体。
 *
 * 存在原因：`fetch` resolve 只代表**响应头**到达，体可能仍在传输。`fetchWithTimeout` 在
 * resolve 时已于 `finally` 中摘掉外部 signal 监听并清掉定时器，因此**此后**的
 * `await response.json()` 既无超时、也不再响应取消——正落在 L1-MR-7 的「无界等待」里。
 *
 * 本函数为该次体读取补回两条兜底（超时 / 外部 signal，任一触发即 settle）。
 * @param {Response} response
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=SHORT_FETCH_TIMEOUT_MS] 体读取超时；`<= 0` 表示不设超时
 * @param {AbortSignal} [opts.signal] 外部取消信号
 * @param {string} [opts.label='读取响应体'] 出错信息中的操作名
 * @returns {Promise<unknown>} 解析后的 JSON
 * @throws {TimeoutError} 超时
 * @throws {Error} 外部 signal 触发的中止（`name` 为 `AbortError`）或 `response.json()` 自身抛错
 */
export function readJsonBounded(response, { timeoutMs = SHORT_FETCH_TIMEOUT_MS, signal, label = '读取响应体' } = {}) {
  if (signal?.aborted) return Promise.reject(makeAbortError(label));

  // 超时/取消竞速只在 core 实现一次；这里只把错误翻译成 UI 契约并保留既有文案格式。
  return coreWithTimeout(response.json(), timeoutMs, { message: label, signal }).catch((err) => {
    if (err?.name === 'TimeoutError') {
      throw new TimeoutError(
        `${label}超时（${Math.round(timeoutMs / 1000)} 秒无响应）`,
        { label, timeoutMs },
      );
    }
    if (err?.name === 'AbortError') throw makeAbortError(label);
    throw err;
  });
}

/**
 * 构造语义明确的 AbortError。
 * 不直接 `new DOMException(...)`——Node 与浏览器对 `DOMException` 的构造签名支持不一，
 * 且上层只依赖 `name` 判别。
 * @param {string} label
 * @returns {Error}
 */
function makeAbortError(label) {
  const err = new Error(`${label || '请求'}已取消`);
  err.name = 'AbortError';
  return err;
}

/**
 * **传输停滞**上限（毫秒）：两次字节到达之间的最大间隔。
 *
 * 与上面几个「总时长」超时**语义不同**，故不共用常量：
 * - 它**不**限制总时长 —— 只要字节持续到达，慢速传输永远不会被它打断（AC-2）；
 * - 它只收敛「连接不死、也不再来字节」这一种形态 —— 此前该形态会让
 *   `reader.read()` **永久 pending**（`L1-MR-7` 禁止的无界等待），而 UI 上「卡住」
 *   与「正在慢速传输」**看起来一样**，用户除了点取消别无他法。
 *
 * ⚠ **60 s 是判断值，不是实测值**。依据：一般请求的总时限 `DEFAULT_FETCH_TIMEOUT_MS`
 * 已是 120 s，停滞守卫要求「两次字节之间」不超过它的一半 —— 比总时限宽松（不误杀慢速传输）、
 * 比「永不超时」严（真挂死能收敛）。**真实校准需要获授权的实例测量**，见
 * `.trellis/spec/frontend/async-bounds.md` 的「待实测校准」节。
 *
 * 调参唯一落点即此处；调用方也可逐次传 `timeoutMs` 覆盖，传 `0` 关闭守卫。
 */
export const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

/**
 * 带**停滞守卫**读一块流数据。
 *
 * 与 `fetchWithTimeout` 的取舍一致（`timeoutMs <= 0` 表示不设守卫），但守的是**间隔**而非**总时长**。
 * 停滞时**必须**先 `reader.cancel()` 再抛错：否则底层流仍被锁住、`fetch` 的 body 不会释放，
 * 等于把「无界等待」从 promise 挪到了流上。
 *
 * 抛 `TimeoutError`（**不是** `AbortError`）——用户主动取消与「宿主挂死」必须能区分，
 * 否则 UI 会把前者说成后者（`fetch-bounds.js` 顶部的既有取舍）。
 *
 * @param {{read: () => Promise<{done: boolean, value?: any}>, cancel?: (reason?: any) => Promise<void>}} reader
 * @param {{timeoutMs?: number, label?: string}} [opts] `timeoutMs <= 0` 表示不设守卫
 * @returns {Promise<{done: boolean, value?: any}>}
 * @throws {TimeoutError} 停滞超时
 */
export function readStreamChunkBounded(reader, { timeoutMs = DOWNLOAD_STALL_TIMEOUT_MS, label = '接收数据' } = {}) {
  if (!(timeoutMs > 0)) return reader.read();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      // 先释放流再抛错：不 cancel 的话底层 body 仍被占用
      Promise.resolve()
        .then(() => reader.cancel?.(new Error(`${label}停滞`)))
        .catch(() => {})
        .finally(() => {
          reject(new TimeoutError(
            `${label}停滞超过 ${Math.round(timeoutMs / 1000)} 秒（宿主可能已挂起）`,
            { label, timeoutMs },
          ));
        });
    }, timeoutMs);

    reader.read().then(
      (chunk) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(chunk);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}
