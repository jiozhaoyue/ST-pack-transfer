/**
 * 局域网互传 · 运行时控制器（执行卡内联）
 *
 * 2026-10-27 重写：不再自建浮层 / 角色页签 / 文件选择器。
 * UI 由 `workbench-view.js` 的模板与 `view.setLan()` 驱动；本文件只做协议与状态。
 *
 * 数据来源：`getSendTargets()` —— 导入区当前勾选的包（index.js 提供）。
 * 接收落地：`onReceive(blob, name)` —— index.js 以 `ORIGINS.LAN` 入库并自动选中。
 *
 * 协议仍是纯前端唯一可行形态：WebRTC DataChannel + 一次性取件码（两跳手工交换）。
 */

import {
  CHUNK_SIZE,
  DIGEST_MAX_BYTES,
  PICKUP_TTL_MS,
  buildSignalPayload,
  buildPeerSignalPayload,
  createPeerQueueManager,
  PEER_CONN_STATES,
  createTransferMachine,
  decodePickupCode,
  encodePickupCode,
  readRtcNetworkConfig,
  saveRtcNetworkConfig,
  resolveRtcIceServers,
  createSignalingRoom,
  fetchSignalingRoom,
  submitSignalingAnswer,
  fileIdentity,
  formatBytes,
  formatRate,
  probeDirectCapability,
  probeDirectEnvironment,
  progressPercent,
  readSignalPayload,
  verifyTransfer,
  /* 接收顺序守卫与会话隔离账本（#36 P1-2）。core 里早已实现并有单测，但生产代码 0 处消费
     ⇒ 注释承诺的「q_done 早于末帧不得 finalize」「legacy 与 peer 不互相关 sink」在真机不存在。 */
  createReceiveGuard,
  createSessionRegistry,
  RECV_SETTLE,
} from '../core/lan-transfer.js';
import { qr } from './qr.js';
import { t } from '../i18n/index.js';
import { createPeerHub, readOrCreateLocalDeviceIdentity } from '../core/lan-peer-hub.js';
import { withTimeout as coreWithTimeout } from '../core/async-utils.js';

const ICE_TIMEOUT_MS = 6000;
const OPEN_TIMEOUT_MS = 15000;
const ACK_INTERVAL_MS = 250;
const ACK_THRESHOLD_BYTES = 1024 * 1024;
/* 2026-11-18 写链合并（DESIGN-split-lan-fixes.md 设计二 3.1）：接收端攒批写盘——
   4 MiB 或 8ms 先到先触发，批任务拼单次 write。
   2026-11-21 吞吐调优第3轮：实测接收端 OPFS 写盘是端到端瓶颈（B 283ms 发完 11.3MB 后卡在 47% 等 A 1.8s），
   批粒度 1MiB→4MiB（写调用再 ÷4）、定时器 30ms→8ms（降低尾块等待），与 256KB 分块配比 16 块/批。 */
const BATCH_WRITE_BYTES = 4 * 1024 * 1024;
const BATCH_WRITE_MS = 8;
/* 2026-11-18 信用流控（设计二 3.2）：复用既有 ack 帧做信用窗口——
   发送端 `offset - lastAckedBytes ≥ 窗口` 时暂停发送，等对端 ack 推进；不新增协议帧。
   250ms 的 ack 时间条件保证窗口至少每 250ms 推进一次，无死锁；
   快链路几乎不停顿，慢链路被对端写速自然限流。
   2026-11-21 吞吐调优：原 8MiB 窗口实测撞顶后从 17.4MB/s 掉到 4–6MB/s（见 perf-lan/lan-verdict.json）；
   放大到 32MiB，使 25MB 级文件全程无需等 ack，消除窗口抖动。 */
const CREDIT_WINDOW = 32 * 1024 * 1024;
/* 信用等待超时：超时=信任对端继续（用户裁定）——重置账本退回 bufferedAmount 本地门限兜底，
   不悬挂、不误杀慢对端；对端真死时 bufferedAmount 卡住 + 通道关闭走既有失败路径。 */
const ACK_STALL_TIMEOUT_MS = 10_000;
/* 发送缓冲排空上限（2026-11-19）：对端不再消费时 bufferedAmount 会永久高于高水位，
   原 while 循环无超时即真·无界等待。超过此值按发送失败处理，让 finally 与队列继续推进。 */
const HIGH_WATER_TIMEOUT_MS = 30_000;
/* 2026-11-17 吞吐修复：每块都 setSend/setRecv 会触发 renderLan() 全量 DOM 重绘，
   成为接收端串行消费瓶颈（1GB 包约 16384 次重绘，实测仅 ~300KB/s）。
   进度 UI 节流到 120ms 一次；速率采样 rateSamples 不受影响，终态仍强制刷新。 */
const UI_THROTTLE_MS = 120;
/* 发送缓冲水位（2026-11-21 吞吐调优第2轮）：
   HIGH=8MiB / LOW=2MiB。原随 CHUNK_SIZE 放大到 16MiB 实测触到 Chrome DataChannel
   发送队列硬上限（~16MiB），发送中抛 "RTCDataChannel send queue is full"（perf-lan-final/run-r1b.log）。
   固定 8MiB 远离硬上限，既保留大块低调用次数，又不溢出；LOW 为 high 的 1/4 保证一次排空跨度足够。 */
const HIGH_WATER_MARK = 8 * 1024 * 1024;
const LOW_WATER_MARK = 2 * 1024 * 1024;
const DISCONNECT_GRACE_MS = 8000;
/* 对等模式续传协商（2026-12-06 审计 A.1）：发送端发 q_meta 后等对端 q_ready 才灌数据，
   等不到（老版本对端）就按 0 起点继续，保持向后兼容。 */
const PEER_READY_TIMEOUT_MS = 8000;
/* 对端忙（q_busy）后的重排退避：立刻重撞只会再次被拒，且白白占住队列。 */
const PEER_BUSY_BACKOFF_MS = 1500;
/* ICE 失败后给 restartIce 一次观察窗口；仍未恢复才判死。
   **不引入外部 STUN/TURN**（离线铁律 G-13 / D-08）。 */
const ICE_RESTART_GRACE_MS = 4000;
/* 半成品侧车元数据后缀：`.part` 文件名是身份哈希，不可逆，
   故另存 name+size 供「可复用半成品」清单展示与同包判定。 */
const PARTIAL_META_SUFFIX = '.meta.json';

/* 会话 key：legacy（单次取件码）与 peer（长连接队列）是两条**独立**通道，
   同一页面可同时使用（同一时刻各自最多一个在途接收）。 */
const LEGACY_SESSION_KEY = 'legacy';
const PEER_SESSION_KEY = 'peer';
/* 「q_done 已到、字节未齐」的最长等待（#36 P1-2）：超过即如实失败并删半成品。
   取值依据：末帧通常在同一毫秒内到达（DataChannel 有序），这里留足写盘抖动余量；
   再长只会让用户对着「接收中」干等（L1-MR-7 有界等待）。 */
const RECV_SETTLE_WAIT_MS = 15_000;

/** 排障日志：`localStorage.setItem('lan-debug','1')` 后刷新页面才输出。 */
function dbg(...args) {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('lan-debug') === '1') {
      console.log('[lan]', ...args);
    }
  } catch { /* 隐私模式 */ }
}

/** 有界等待：到点返回 false，调用方据此报错——**不允许 promise 永远 pending**（L1-MR-7）。 */
function onceEvent(target, type, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      target.removeEventListener(type, onEvent);
      clearTimeout(timer);
      resolve(ok);
    };
    const onEvent = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    target.addEventListener(type, onEvent, { once: true });
  });
}

/** 把攒下的块拼成单个 Uint8Array（一次性分配 pendingBytes）；单块直达时原样返回，零拷贝。 */
export function mergeChunks(chunks, totalBytes) {
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

/**
 * 接收端攒批器（纯逻辑，Node 可测；装配在 bindReceiverChannel）。
 * 「N 字节或 T ms 先到先触发」：批满立即 flush；否则首块入队起计时，到点 flush 兜底
 * （慢速链路批不满时避免写盘饥饿）。flush() 同步拼接 pending 并交给 onFlush，
 * 返回 onFlush 的返回值（通常是被挂上写链的 promise）；pending 为空时是 no-op 返回 null。
 */
export function createChunkBatcher({ batchBytes = BATCH_WRITE_BYTES, batchMs = BATCH_WRITE_MS, onFlush } = {}) {
  let pending = [];
  let pendingBytes = 0;
  let timer = null;
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  function flush() {
    clearTimer();
    if (pendingBytes <= 0) return null;
    const merged = mergeChunks(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    return onFlush(merged);
  }
  function push(chunk) {
    pending.push(chunk);
    pendingBytes += chunk.byteLength;
    if (pendingBytes >= batchBytes) { flush(); return; }
    if (!timer) timer = setTimeout(() => { timer = null; flush(); }, batchMs);
  }
  /** 丢弃 pending（cancel / 失败 / 新 meta）：丢的是「尚未写盘」的数据，校验必然失败，方向正确。 */
  function reset() {
    clearTimer();
    pending = [];
    pendingBytes = 0;
  }
  return { push, flush, reset, get pendingBytes() { return pendingBytes; } };
}

/**
 * 发送端信用等待（设计二 3.2）：有界等 ack / ok / err 任意一帧（监听 message 事件，
 * 与 bindSenderChannel 的 onmessage 属性互不干扰；ok/err 到达说明校验流程已接管，继续等 ack 无意义）。
 * 到点返回 false——调用方按「信任对端继续」处理（用户裁定），绝不悬挂。
 */
export function waitForCreditAck(dc, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      dc.removeEventListener('message', onMsg);
      clearTimeout(timer);
      resolve(ok);
    };
    const onMsg = (event) => {
      if (typeof event.data !== 'string') return;
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.t === 'ack' || msg.t === 'ok' || msg.t === 'err') finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    dc.addEventListener('message', onMsg);
  });
}

/**
 * 摘要使用 core 的唯一实现（`codec-utils.sha256Hex`）。
 *
 * 本文件曾有私有副本：同样的 `crypto.subtle.digest` + 十六进制拼接写了两份，
 * 一旦其中一份改了错误处理（例如无 subtle 时的返回值），LAN 两端算出的摘要
 * 就会不一致——表现为「传输成功率随环境漂移」。现在只保留一处实现。
 */
import { sha256Hex as sharedSha256Hex } from '../core/codec-utils.js';
async function sha256Hex(bytes) {
  try {
    return await sharedSha256Hex(bytes);
  } catch (err) {
    dbg('sha256 failed', err?.message || String(err));
    return '';
  }
}

function memorySink() {
  const parts = [];
  let bytes = 0;
  return {
    kind: 'memory',
    get bytes() { return bytes; },
    async write(chunk) { parts.push(chunk); bytes += chunk.byteLength; },
    async finalize() { return new Blob(parts); },
    async close() {},
  };
}

/**
 * OPFS 增量落盘；不可用或配额拒绝时返回 null，调用方回落内存。
 *
 * @param {string} fileId 稳定文件身份（同一份包跨会话不变，续传才可能命中）
 * @param {{append?: boolean}} [opts] append=false 时**截断重写**：用于「不能续传」的场景，
 *   避免把新包追到旧残留后面（旧 100 MB + 新整包的翻倍写入）。
 */
async function opfsSink(fileId, { append = true } = {}) {
  try {
    if (typeof navigator?.storage?.getDirectory !== 'function') return null;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lan-transfer', { create: true });
    const name = `${fileId}.part`;
    const handle = await dir.getFileHandle(name, { create: true });
    const existing = await handle.getFile();
    let bytes = append ? existing.size : 0;
    const writable = append
      ? await handle.createWritable({ keepExistingData: true })
      : await handle.createWritable();
    let closed = false;
    const closeWriter = async () => {
      if (closed) return;
      closed = true;
      try { await writable.close(); } catch { /* 已关闭 */ }
    };
    return {
      kind: 'opfs',
      get bytes() { return bytes; },
      async write(chunk) {
        await writable.write({ type: 'write', position: bytes, data: chunk });
        bytes += chunk.byteLength;
      },
      async finalize() {
        await closeWriter();
        // **不在这里删 .part**：OPFS 的 File 可能仍是惰性读取，先删会让后续
        // `arrayBuffer()`（摘要 / 入库）抛错并静默退化成「仅核对大小」。
        // 清理交给 success 之后的 `discardPartial`。
        return handle.getFile();
      },
      async close() { await closeWriter(); },
    };
  } catch {
    return null;
  }
}

async function partialBytes(fileId) {
  if (!fileId) return 0;
  try {
    if (typeof navigator?.storage?.getDirectory !== 'function') return 0;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lan-transfer', { create: false });
    const handle = await dir.getFileHandle(`${fileId}.part`, { create: false });
    return (await handle.getFile()).size;
  } catch {
    return 0;
  }
}

/** 丢弃某个包的半成品（用户主动放弃，或核对失败后确定内容已坏）。 */
async function discardPartial(fileId) {
  if (!fileId) return;
  try {
    if (typeof navigator?.storage?.getDirectory !== 'function') return;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lan-transfer', { create: false });
    await dir.removeEntry(`${fileId}.part`).catch(() => { /* 不存在即视为已丢弃 */ });
    // 侧车元数据一并清掉：留下孤儿 meta 会让清单显示一个不存在的半成品。
    await dir.removeEntry(`${fileId}${PARTIAL_META_SUFFIX}`).catch(() => {});
  } catch {
    /* 目录不存在即视为已丢弃 */
  }
}

/**
 * 写/读半成品的侧车元数据（`<fileId>.meta.json`）。
 *
 * 为什么需要：`.part` 文件名是身份哈希（`f<base36>`），**不可逆**，无法从文件名
 * 还原「哪个包、多大」，也就无法在 UI 上让用户认出「这是刚才那个 3 GB 的包」。
 * 侧车只在有 name+size 时写，缺失时清单一律不展示（宁可不显示，不显示错的）。
 */
async function writePartialMeta(fileId, meta) {
  if (!fileId) return;
  try {
    if (typeof navigator?.storage?.getDirectory !== 'function') return;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lan-transfer', { create: true });
    const handle = await dir.getFileHandle(`${fileId}${PARTIAL_META_SUFFIX}`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify({
      fileId,
      name: String(meta?.name || ''),
      size: Number(meta?.size) || 0,
      taskId: String(meta?.taskId || ''),
      updatedAt: Date.now(),
    }));
    await writable.close();
  } catch { /* 侧车是增强项，失败不影响落盘 */ }
}

async function readPartialMeta(dir, fileId) {
  try {
    const handle = await dir.getFileHandle(`${fileId}${PARTIAL_META_SUFFIX}`, { create: false });
    const text = await (await handle.getFile()).text();
    const meta = JSON.parse(text);
    return {
      fileId,
      name: String(meta?.name || ''),
      size: Number(meta?.size) || 0,
      taskId: String(meta?.taskId || ''),
    };
  } catch {
    return null;
  }
}

/**
 * 扫描 `lan-transfer/` 目录，列出**可复用的半成品**。
 *
 * 只列同时满足三条的条目：有 `.part`、有侧车 name+size、`0 < bytes <= size`。
 * 其余（无侧车的老残留、超长残留、空文件）不展示——宁缺勿错。
 *
 * @returns {Promise<Array<{fileId:string,name:string,size:number,bytes:number,pct:number,taskId:string}>>}
 */
async function listPartials() {
  const out = [];
  try {
    if (typeof navigator?.storage?.getDirectory !== 'function') return out;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lan-transfer', { create: false });
    const entries = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle?.kind === 'file' && name.endsWith('.part')) entries.push(name);
    }
    for (const name of entries) {
      const fileId = name.slice(0, -'.part'.length);
      const meta = await readPartialMeta(dir, fileId);
      if (!meta || !meta.name || meta.size <= 0) continue;
      let bytes = 0;
      try {
        const handle = await dir.getFileHandle(name, { create: false });
        bytes = (await handle.getFile()).size;
      } catch { continue; }
      // 超过声明体积的残留在语义上无法解释（旧实现可能已追加过整包），不复用。
      if (bytes <= 0 || bytes > meta.size) continue;
      out.push({ ...meta, bytes, pct: progressPercent(bytes, meta.size) });
    }
  } catch { /* 目录不存在 = 没有半成品 */ }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** 等 ICE 收集完成；上限 `ICE_TIMEOUT_MS`，到点即使未完成也继续（非 trickle 的真实形态）。 */
async function waitIceComplete(pc) {
  const deadline = Date.now() + ICE_TIMEOUT_MS;
  while (pc.iceGatheringState !== 'complete' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return pc.iceGatheringState === 'complete';
}

/**
 * 给任意 promise 加上限——超时抛错，调用方据此报失败。
 *
 * 实现复用 core 的唯一版本（`async-utils.withTimeout`），本文件只保留
 * 「超时文案走 i18n」这层薄适配：core 不认识 UI 的 label 概念，也不该认识。
 *
 * @param {Promise<any>} promise
 * @param {number} ms
 * @param {string} label 已本地化的动作名（用于错误文案）
 * @returns {Promise<any>}
 */
function withTimeout(promise, ms, label) {
  return coreWithTimeout(promise, ms, { message: t('lan.timeout', { label }) });
}

/** 时长文案：单位由 i18n 决定；核心 `formatDuration` 保持与 UI 无关的中文实现。 */
function durationText(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (total < 60) return t('lan.duration.sec', { n: total });
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? t('lan.duration.minSec', { m, s }) : t('lan.duration.min', { m });
}

export function mountLanTransferPanel({ view, getSendTargets = null, getSendTargetsByIds = null, onReceive = null } = {}) {
  const localDevice = readOrCreateLocalDeviceIdentity();
  const peerHub = createPeerHub();
  const peerChannels = new Map();

  if (!view || typeof document === 'undefined') return null;

  const directEnv = probeDirectEnvironment();
  const capability = probeDirectCapability({ isSecureContext: directEnv.secure, hasRTC: directEnv.hasRtc });
  const setSend = (patch) => view.setLan({ send: patch });
  const setRecv = (patch) => view.setLan({ recv: patch });
  const toast = (msg) => view.toast(msg);
  /**
   * 直连能力不可用时统一出口：原因 + 怎么办 + 三联引导，禁止只报一句状态。
   *
   * 用户 2026-12-07 实机截图事故：界面只弹「当前地址不是安全上下文」，
   * 没说该做什么。这里把 core 已算好的 `detail`（四条出路）与 `actions`
   * 一并交付给富结构提示，用户能立刻选一条走。
   *
   * @returns {boolean} 始终 false，便于调用方写成 `if (!directOrExplain()) return;`
   */
  function directOrExplain() {
    if (capability.direct) return true;
    /* 非安全上下文是「限制」而非崩溃：仍给出路，但级别标为 warn，
       避免用户误以为插件坏了（core 的 detail 已写清具体做法）。 */
    view.notifyFailure?.({
      msg: capability.reason,
      hint: capability.detail,
      helpTopic: 'transfer',
      docSlug: 'transfer',
      correlationId: '',
    }) ?? view.toast(capability.reason);
    return false;
  }
  const log = (level, msg) => view.pushLog(level, msg);

  // ── 运行时状态 ──
  let pc = null;
  let channel = null;
  let machine = createTransferMachine();
  let expiryTimer = null;
  let currentFile = null;
  let queue = [];
  let queueIndex = 0;

  let sendState = 'idle'; // idle | waiting | connecting | sending | done | failed | cancelled
  let recvState = 'idle'; // idle | connecting | receiving | done | failed
  let incoming = null;
  let pendingOffer = null;
  let writeChain = Promise.resolve();
  /* 本次接收的顺序守卫（#36 P1-2）：**按会话分开**。
     为什么不能只有一份：legacy 与 peer 可同时使用，共用一份账本会让「peer 的字节」
     记进 legacy 的期望里（两端都判溢出）。`null` 表示该会话当前没有在收任务。 */
  const recvGuards = { [LEGACY_SESSION_KEY]: null, [PEER_SESSION_KEY]: null };
  const getRecvGuard = (key) => recvGuards[key] || null;
  const setRecvGuard = (key, guard) => { recvGuards[key] = guard; };
  /** legacy 的守卫（本文件历史变量名，保持既有调用点可读）。 */
  const legacyRecvGuard = () => getRecvGuard(LEGACY_SESSION_KEY);
  const peerRecvGuard = () => getRecvGuard(PEER_SESSION_KEY);
  /* q_done 已到但字节还没对齐时的待收尾登记（防止重复 q_done 起两条 finalize 流程）。
     结构：`{ expectedBytes, expectedDigest, taskId }` */
  let recvPendingDone = null;
  /* 放行判定是否在途（避免每来一帧就并发起一条 settleReceiveIfReady）。 */
  let recvSettleInflight = false;
  /* 有界等待句柄：q_done 未对齐时启动，到点仍未到齐即如实失败。 */
  let recvSettleTimer = null;
  /* 会话隔离账本（#36 P1-2）：legacy 单次传输与 peer 长连接各自持有自己的 sink 与收尾动作，
     任何一侧 closeSession 都不得误关另一侧仍在写的 sink。
     key 固定为 `LEGACY_SESSION_KEY` / `PEER_SESSION_KEY`，closeAll 仅用于页面卸载。 */
  const sessions = createSessionRegistry({
    onClose: (key, sink) => {
      try { void sink?.close?.(); } catch { /* 已关闭 */ }
      dbg('session closed', key);
    },
  });
  let doneWaiter = null;
  let doneWaitTimer = null; // 等待对端确认的超时句柄，需在 settle 的各路径清理
  let cancelRequested = false;
  let rateSamples = [];
  /** 接收端 ack 节流账本（已落写字节的 ack 基准）。与发送端信用账本分开——同一页面可同时收发。 */
  let ackBytes = 0;
  let ackAt = 0;
  /** 发送端信用账本：对端最近一次 ack 回报的已落写字节。初值在 sendFile 里对齐续传起点。 */
  let lastAckedBytes = 0;
  let lastRecvUiAt = 0;
  /** 内存兜底时的半成品；键为 fileId。OPFS 半成品直接读盘，不进这个表。 */
  const partials = new Map();

  /* 接收端批写装配（设计二 3.1）：数据帧只进攒批器，写链上每批一个任务。
     语义与旧逐块链逐条对应：等 sink 就绪（数据帧可先于 OPFS 打开到达，绝不丢块）→
     单次 write → advanceReceived（按落写字节数推进，续传语义不变）→ UI 节流 → ack 判定（per-flush）。
     错误沿既有 `.catch(err => failRecv(...))` 传播，形态不变。 */
  const recvBatcher = createChunkBatcher({
    batchBytes: BATCH_WRITE_BYTES,
    batchMs: BATCH_WRITE_MS,
    onFlush: (merged) => {
      const current = incoming;
      if (!current) { dbg('batch dropped: no incoming', merged.byteLength); return; }
      writeChain = writeChain.then(async () => {
        // 等 sink 就绪再写：数据帧可以来得比 OPFS 打开更早（实测首 8 块）。
        const sink = current.sink || await current.sinkReady;
        if (!sink) { dbg('batch dropped: sink unavailable', merged.byteLength); return; }
        await sink.write(merged);
        const bytes = sink.bytes;
        current.batches = (current.batches || 0) + 1;
        if (current.batches % 8 === 0) dbg('recv batch', current.batches, bytes, current.size);
        try { machine.advanceReceived(merged.byteLength); } catch { /* 状态已终态 */ }
        /* 进度 UI 节流：每批（而非每块）到达节流窗口才全量 renderLan()；
           速率采样由 transferDetail()→rateOf() 在窗口内完成。
           终态 100% 由 'done' 控制帧强制刷新，不受此节流影响。 */
        const uiNow = Date.now();
        if (uiNow - lastRecvUiAt >= UI_THROTTLE_MS) {
          lastRecvUiAt = uiNow;
          setRecv({ phase: t('lan.phase.receiving'), pct: progressPercent(bytes, current.size), detail: transferDetail(bytes, current.size) });
        }
        const now = Date.now();
        if (bytes - ackBytes >= ACK_THRESHOLD_BYTES || now - ackAt >= ACK_INTERVAL_MS) {
          ackBytes = bytes;
          ackAt = now;
          try { channel?.send(JSON.stringify({ t: 'ack', bytes })); } catch { /* 通道已断 */ }
        }
      }).catch((err) => failRecv(err.message));
    },
  });

  if (!capability.direct) {
    /* 直连不可用不再静默：挂载即写一条诊断日志，记录稳定 code 与环境事实
       （secure / rtc / origin / UA），用户排障时能在日志面板与导出日志里看到。 */
    log('WARN', t('lan.log.directUnavailable', {
      reason: capability.reason,
      code: capability.code || '-',
      secure: directEnv.secure ? '1' : '0',
      rtc: directEnv.hasRtc ? '1' : '0',
      origin: directEnv.origin || '-',
      ua: (directEnv.userAgent || '-').slice(0, 160),
    }));
    /* 页面初始态就把「怎么办」写在面板上，而不是等用户点了才弹一句原因。
       面板 phase 短、detail 承载做法（core 的 detail 已是四条出路的短句）。 */
    setSend({ phase: capability.reason, detail: capability.detail || t('lan.hintManual'), error: false });
    setRecv({ phase: capability.reason, detail: capability.detail || t('lan.hintManual') });
  }

  const isActiveSend = () => sendState === 'waiting' || sendState === 'connecting' || sendState === 'sending';

  /**
   * 收尾**指定会话**（#36 P1-2）。
   *
   * 真实缺陷（HANDOFF §2.3 第 3 项）：legacy 与 peer 共用同一个 `incoming` / `recvBatcher`，
   * 任一侧结束都调同一个 `closeSession()`，于是「peer 传输中粘贴 legacy 取件码」会把
   * peer 正在写的 sink 一起关掉（用户看到「接收莫名其妙没了」）。
   *
   * 现在：连接级资源（pc / channel / expiryTimer / doneWaiter）只有 legacy 用，
   * 按 key 分开收尾；接收侧（攒批器 / sink / 守卫）也只清该会话自己的那一份。
   *
   * @param {'legacy'|'peer'} [key='legacy'] 要收尾的会话；不传时按旧语义收尾 legacy。
   */
  function closeSession(key = LEGACY_SESSION_KEY) {
    const session = String(key || LEGACY_SESSION_KEY);
    if (session === LEGACY_SESSION_KEY) {
      if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
      try { channel?.close(); } catch { /* 已关闭 */ }
      try { pc?.close(); } catch { /* 已关闭 */ }
      channel = null;
      pc = null;
      // 发送端可能正卡在「等待对端核对」：必须显式 settle，不能把 promise 留悬。
      if (doneWaiter) {
        const cb = doneWaiter;
        doneWaiter = null;
        if (doneWaitTimer) { clearTimeout(doneWaitTimer); doneWaitTimer = null; }
        cb(false, t('lan.err.sessionClosed'));
      }
    }
    /* 注意：这里**不能**直接调用 stopPeerPing / cancelPeerPump。
       它们是稍后才定义的函数声明（在「对等长运行时」区块里），本函数在挂载阶段
       就会被 closeSession（例如 acceptOffer 第一行）执行到，此时 const 初始化尚未完成，
       直接调用会命中 TDZ 并在真机抛 ReferenceError。peer 侧清理统一由
       peerDisconnect（唯一持有 peerPc/peerDc/心跳/补漏定时器的入口）负责。 */
    // 接收侧只清该会话登记的那一份：攒批器是**共享**的（两条通道复用同一写链），
    // 因此只有在该会话确实收尾后才 reset（由 sessions.close 的回调统一关闭 sink）。
    const entry = sessions.get(session);
    const fileId = entry?.fileId ? String(entry.fileId) : '';
    if (fileId) {
      const wasIncoming = incoming && String(incoming.fileId) === fileId;
      if (entry?.sink?.kind === 'opfs') partials.delete(fileId);
      if (wasIncoming) incoming = null;
      if (session === LEGACY_SESSION_KEY) { setRecvGuard(LEGACY_SESSION_KEY, null); recvPendingDone = null; }
    }
    /* 直接 close（**不要**先 detach）：detach 会把 entry.sink 置空，
       随后 onClose 拿到的就是 null ⇒ sink 永远不会被关，文件句柄泄漏。
       关闭动作由 registry 的 onClose 统一执行，这里只负责触发。 */
    sessions.close(session);
    // 只有**没有任何会话**还登记着资源时才丢弃 pending：否则会丢另一侧尚未写盘的数据。
    if (sessions.size === 0) recvBatcher.reset();
    // 让「某一侧收尾」不影响另一侧：writeChain 是共享串行链，此处**不重置**
    // （重置会让另一侧已入链的写任务丢失完成回调）。
  }

  /** 页面卸载 / 用户主动断开全部：显式全局收尾（唯一允许 closeAll 的位置）。 */
  function closeAllSessions() {
    closeSession(LEGACY_SESSION_KEY);
    closeSession(PEER_SESSION_KEY);
    sessions.closeAll();
    recvBatcher.reset();
    incoming = null;
    setRecvGuard(LEGACY_SESSION_KEY, null);
    setRecvGuard(PEER_SESSION_KEY, null);
    recvPendingDone = null;
    if (recvSettleTimer) { clearTimeout(recvSettleTimer); recvSettleTimer = null; }
  }

  /**
   * peer 通道是否正在接收（#36 P1-2）。
   * 判据取**账本 + 会话登记**两处：`incoming` 是共享变量，被 legacy 抢走后就不再可信。
   */
  function isPeerReceiving() {
    const entry = sessions.get(PEER_SESSION_KEY);
    if (entry && entry.fileId) return true;
    const guard = peerRecvGuard();
    return Boolean(guard && guard.getState().receivedBytes > 0 && !guard.isSettled());
  }

  /** legacy 是否正在收（同上，用于 peer 侧回 q_busy 的判定）。 */
  function legacyReceiving() {
    if (recvState === 'receiving' || recvState === 'connecting') return true;
    const entry = sessions.get(LEGACY_SESSION_KEY);
    return Boolean(entry && entry.fileId);
  }

  /**
   * 绑定连接级失败处理。
   *
   * 2026-12-06（审计 A.1 第 54-58 行）：`iceServers: []` 是刻意取舍——不引入任何外部
   * STUN/TURN，零网络依赖（D-08），因此**仅同一二层网段可用**。代价是：跨网段、
   * AP 隔离、双频分离、企业 VLAN 环境下必然失败。原先失败只报「连接失败」，
   * 用户不知道该换网络。现在：
   *   1. `restartIce()` 存在时先低成本重试一次，**仍不引入外部 ICE 服务**；
   *   2. 观察窗口内没恢复才判死，并把可操作建议（同一路由器 / 关 AP 隔离 / 换云端或 U 盘）
   *      一并带给 onFail，由调用方显示。
   *
   * @param {RTCPeerConnection} local
   * @param {(msg: string) => void} onFail
   * @param {{isCurrent?: () => boolean}} [opts] 供对等模式判断「这条 pc 是否仍是当前连接」
   */
  function bindConnection(local, onFail, opts = {}) {
    const isCurrent = typeof opts.isCurrent === 'function' ? opts.isCurrent : () => pc === local;
    let failedNotified = false;
    let restartTimer = null;
    let disconnectTimer = null;
    let restartTried = false;

    const advice = () => `${t('lan.err.connectFailed')} · ${t('lan.err.iceAdvice')}`;

    const clearRestartTimer = () => {
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    };

    const clearDisconnectTimer = () => {
      if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
    };

    const giveUp = () => {
      if (failedNotified) return;
      failedNotified = true;
      clearRestartTimer();
      clearDisconnectTimer();
      onFail(advice());
    };

    /* 先试一次 restartIce；窗口内恢复则撤销判死，窗口到点仍未好才报错。
       注意：restartIce 只是重新收集**本机候选**，不查询任何外部 ICE 服务。 */
    const tryRestart = () => {
      if (restartTried) { giveUp(); return; }
      restartTried = true;
      let ok = false;
      try {
        if (typeof local.restartIce === 'function') { local.restartIce(); ok = true; }
      } catch { ok = false; }
      if (!ok) { giveUp(); return; }
      dbg('ice restart requested');
      clearRestartTimer();
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (local.connectionState === 'connected') return;
        giveUp();
      }, ICE_RESTART_GRACE_MS);
    };

    const onConnFail = () => {
      // 已被替换/已关闭的 pc 不参与判死，避免旧连接把新会话打成失败。
      if (!isCurrent()) return;
      tryRestart();
    };

    local.addEventListener('connectionstatechange', () => {
      const state = local.connectionState;
      dbg('connection', state, local.iceConnectionState);
      if (state === 'connected') {
        clearRestartTimer();
        clearDisconnectTimer();
        return;
      }
      if (state === 'failed') onConnFail();
      if (state === 'disconnected') {
        clearDisconnectTimer();
        disconnectTimer = setTimeout(() => {
          disconnectTimer = null;
          if (isCurrent() && local.connectionState === 'disconnected') onFail(t('lan.err.disconnected'));
        }, DISCONNECT_GRACE_MS);
      }
    });

    /* 有些浏览器（实测 Chrome 极少、Firefox 偶发）只更新 iceConnectionState 而
       connectionState 停在 connecting：单独监听，否则这种失败永远静默。 */
    local.addEventListener('iceconnectionstatechange', () => {
      if (local.iceConnectionState === 'failed') onConnFail();
    });
  }

  function rateOf(bytes, total) {
    const now = Date.now();
    rateSamples.push({ t: now, b: bytes });
    while (rateSamples.length > 2 && now - rateSamples[0].t > 3000) rateSamples.shift();
    const first = rateSamples[0];
    const dt = now - first.t;
    if (dt < 300) return { rate: 0, eta: 0 };
    const rate = ((bytes - first.b) / dt) * 1000;
    const eta = rate > 0 ? ((total - bytes) / rate) * 1000 : 0;
    return { rate, eta };
  }

  function transferDetail(bytes, total) {
    const { rate, eta } = rateOf(bytes, total);
    const tail = rate > 0 ? ` · ${formatRate(rate)} · ${t('lan.detail.remaining', { duration: durationText(eta) })}` : '';
    return `${formatBytes(bytes)} / ${formatBytes(total)}${tail}`;
  }

  async function ensureQrReady() {
    // 编码器是静态 ESM 导入，恒可用；这里只做能力探测，**不再**为生成二维码去加载扫码库。
    try {
      if (typeof qr.encodeReady === 'function' && !qr.encodeReady()) {
        dbg('qr encoder unavailable');
      }
    } catch (err) { dbg('qr encoder check failed', err?.message || String(err)); }
  }

  // ── 发送端 ──
  function failSend(message) {
    if (sendState === 'failed' || sendState === 'cancelled') return;
    sendState = 'failed';
    try { machine.fail(message); } catch { /* 已终态 */ }
    setSend({
      code: '', answer: '', phase: t('lan.phase.failed'), detail: message,
      pct: 0, busy: false, waiting: false, done: false, error: true,
    });
    closeSession();
    log('ERROR', t('lan.log.sendFailed', { msg: message }));
  }

  function finishSend(detail) {
    try { machine.finish(); } catch { /* 已终态 */ }
    sendState = 'done';
    setSend({
      code: '', answer: '', phase: t('lan.phase.sent'), detail,
      pct: 100, busy: false, waiting: false, done: true, error: false,
    });
    closeSession();
    log('INFO', t('lan.log.sendDone', { name: currentFile?.name || '' }));
    queueIndex += 1;
    if (queueIndex < queue.length) {
      const next = queue[queueIndex];
      setTimeout(() => {
        if (sendState !== 'done' || queueIndex >= queue.length) return;
        void startSend(next).catch((err) => failSend(err.message));
      }, 350);
    } else {
      queue = [];
      queueIndex = 0;
    }
  }

  function bindSenderChannel(dc) {
    dc.onopen = () => {
      if (sendState === 'connecting') setSend({ phase: t('lan.phase.connectedReady'), detail: '' });
    };
    dc.onclose = () => { if (sendState === 'sending') failSend(t('lan.err.channelClosed')); };
    dc.onerror = () => { if (sendState === 'sending' || sendState === 'connecting') failSend(t('lan.err.channelError')); };
    dc.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.t === 'ack') { lastAckedBytes = Number(msg.bytes) || 0; return; }
      if (msg.t === 'ok' && doneWaiter) { const cb = doneWaiter; doneWaiter = null; if (doneWaitTimer) { clearTimeout(doneWaitTimer); doneWaitTimer = null; } cb(true, ''); return; }
      if (msg.t === 'err' && doneWaiter) { const cb = doneWaiter; doneWaiter = null; if (doneWaitTimer) { clearTimeout(doneWaitTimer); doneWaitTimer = null; } cb(false, msg.message || t('lan.err.peerVerifyFailed')); }
    };
  }

  async function startSend(file) {
    if (!file) throw new Error(t('lan.err.noFile'));
    closeSession();
    machine = createTransferMachine();
    cancelRequested = false;
    sendState = 'waiting';
    currentFile = file;
    rateSamples = [];
    await ensureQrReady();

    const queueLabel = queue.length > 1 ? t('lan.queueLabel', { i: queueIndex + 1, n: queue.length }) : '';
    setSend({
      code: '', answer: '', phase: t('lan.phase.preparing'), detail: `${queueLabel}${file.name} · ${formatBytes(file.size)}`,
      pct: 0, busy: false, waiting: true, done: false, error: false,
    });

    const local = new RTCPeerConnection(resolveRtcIceServers(readRtcNetworkConfig()));
    pc = local;
    bindConnection(local, failSend);
    const dc = local.createDataChannel('pack', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
    channel = dc;
    bindSenderChannel(dc);

    machine.openPickup({ total: file.size, ttlMs: PICKUP_TTL_MS });
    expiryTimer = setTimeout(() => {
      if (machine.isPickupValid()) failSend(t('lan.err.codeExpired'));
    }, PICKUP_TTL_MS);

    const offer = await local.createOffer();
    await local.setLocalDescription(offer);
    await waitIceComplete(local);
    if (sendState !== 'waiting') return;
    const code = await encodePickupCode(buildSignalPayload({
      role: 'offer',
      sdp: local.localDescription.sdp,
      file,
    }));
    setSend({
      code, phase: t('lan.phase.handOffCode'),
      detail: `${queueLabel}${file.name} · ${formatBytes(file.size)}`,
      busy: false, waiting: true,
    });
    log('INFO', t('lan.log.codeReady', { name: file.name }));
    dbg('offer ready', file.size, local.iceGatheringState);
  }

  async function sendFile(resumeFrom) {
    const dc = channel;
    if (!dc) throw new Error(t('lan.err.channelNotReady'));
    if (dc.readyState !== 'open') {
      const opened = await onceEvent(dc, 'open', OPEN_TIMEOUT_MS);
      if (!opened || dc.readyState !== 'open') throw new Error(t('lan.err.channelNotOpen'));
    }

    machine.start();
    sendState = 'sending';
    setSend({ busy: true, waiting: false, phase: t('lan.phase.sending'), pct: 0, detail: '' });

    const file = currentFile;
    const total = file.size;
    const fileId = fileIdentity(file);

    /* digest 策略（设计二 3.3 选项 a，2026-11-18 裁定）：≤512 MB 整块算 SHA-256；
       超限两端都不算摘要，verifyTransfer 退字节核对并以 digestChecked:false 如实标注（既有语义）。
       流式 sha256 需引入新 vendor 依赖（G-07 需授权），本版不落地，记为后续增强项。 */
    let digest = '';
    if (total <= DIGEST_MAX_BYTES) {
      try { digest = await sha256Hex(new Uint8Array(await file.arrayBuffer())); } catch { digest = ''; }
    }

    dc.send(JSON.stringify({ t: 'meta', name: file.name, size: total, fileId, digest }));
    dbg('send meta', { total, fileId, digest: Boolean(digest), resumeFrom });

    let offset = Math.max(0, Math.min(Number(resumeFrom) || 0, total));
    // 信用账本与续传起点同源：对端 sink.bytes 就是从这个起点接着落的（resume 语义不变）。
    lastAckedBytes = offset;
    rateSamples = [{ t: Date.now(), b: offset }];
    let lastSendUiAt = 0;
    let drainDeadline = 0;
    if (offset > 0) setSend({ pct: progressPercent(offset, total), phase: t('lan.phase.resuming'), detail: transferDetail(offset, total) });

    while (offset < total) {
      if (cancelRequested) throw new Error(t('lan.err.cancelled'));
      if (dc.readyState !== 'open') throw new Error(t('lan.err.channelClosed'));
      /* 信用门限（对端背压）：在飞未确认字节 ≥ CREDIT_WINDOW 时暂停，等 ack 推进。
         本地 bufferedAmount 门限只反映「未发完」，对端写不动时它管不到——
         两层独立限流（本地 8 MiB + 对端信用 32 MiB）合并成链积压的硬上界。 */
      if (offset - lastAckedBytes >= CREDIT_WINDOW) {
        const got = await waitForCreditAck(dc, ACK_STALL_TIMEOUT_MS);
        if (!got) lastAckedBytes = offset; // 超时=信任对端继续（用户裁定）：窗口重置，退回本地门限兜底
        continue;
      }
      if (dc.bufferedAmount > HIGH_WATER_MARK) {
        if (!drainDeadline) drainDeadline = Date.now() + HIGH_WATER_TIMEOUT_MS;
        if (Date.now() > drainDeadline) throw new Error(t('lan.err.sendStalled'));
        await onceEvent(dc, 'bufferedamountlow', 250);
        continue;
      }
      drainDeadline = 0;
      const end = Math.min(offset + CHUNK_SIZE, total);
      const chunk = await file.slice(offset, end).arrayBuffer();
      if (dc.readyState !== 'open') throw new Error(t('lan.err.channelClosed'));
      dc.send(chunk);
      offset = end;
      try { machine.advanceSent(chunk.byteLength); } catch { /* 状态已终态 */ }
      /* 进度 UI 节流：只每 UI_THROTTLE_MS 重绘一次，避免全量 renderLan() 拖垮吞吐。
         速率采样由 transferDetail()→rateOf() 在该节流窗口内完成，3 秒窗口足够准确。 */
      const uiNow = Date.now();
      if (uiNow - lastSendUiAt >= UI_THROTTLE_MS) {
        lastSendUiAt = uiNow;
        setSend({ pct: progressPercent(offset, total), phase: t('lan.phase.sending'), detail: transferDetail(offset, total) });
      }
    }

    dc.send(JSON.stringify({ t: 'done', bytes: total, digest }));
    dbg('send done', total);
    setSend({
      phase: t('lan.phase.waitVerify'), pct: 100,
      detail: `${formatBytes(total)} · ${digest ? t('lan.detail.digestSent') : t('lan.detail.sizeOnly')}`,
    });

    const waitMs = Math.max(30_000, 5_000 + (total / (1024 * 1024)) * 2_000);
    const confirmed = await new Promise((resolve) => {
      doneWaiter = (success, message) => resolve({ success, message });
      doneWaitTimer = setTimeout(() => {
        if (!doneWaiter) return;
        doneWaiter = null;
        doneWaitTimer = null;
        resolve({ success: false, message: t('lan.err.verifyTimeout') });
      }, waitMs);
    });
    if (doneWaitTimer) { clearTimeout(doneWaitTimer); doneWaitTimer = null; }
    if (!confirmed.success) throw new Error(confirmed.message || t('lan.err.peerNotConfirmed'));

    finishSend(digest ? t('lan.detail.digestMatch') : t('lan.detail.sizeOnly'));
  }

  async function generate() {
    if (!directOrExplain()) return;
    if (isActiveSend()) { toast(t('lan.toast.busy')); return; }
    let targets = [];
    try {
      targets = typeof getSendTargets === 'function' ? await getSendTargets() : [];
    } catch (err) {
      toast(t('lan.toast.readFailed', { msg: err.message }));
      return;
    }
    if (!targets.length) { toast(t('lan.toast.selectPack')); return; }
    queue = targets;
    queueIndex = 0;
    sendState = 'idle';
    void startSend(queue[0]).catch((err) => failSend(err.message));
  }

  async function applyAnswer(code) {
    if (!directOrExplain()) return;
    if (sendState === 'done') { toast(t('lan.toast.alreadyDone')); return; }
    if (!pc || !currentFile) { toast(t('lan.toast.needCode')); return; }
    if (sendState === 'connecting' || sendState === 'sending') return;

    let payload = null;
    try {
      payload = readSignalPayload(await decodePickupCode(code));
    } catch (err) {
      failSend(err.message);
      return;
    }
    if (payload.role !== 'answer') { failSend(t('lan.err.notAnswerCode')); return; }

    try {
      machine.connecting();
      sendState = 'connecting';
      setSend({ answer: String(code || '').trim(), busy: true, waiting: false, phase: t('lan.phase.connecting'), pct: 0, detail: '' });
      await withTimeout(
        pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp }),
        12_000,
        t('lan.label.applyAnswer'),
      );
      await sendFile(payload.resumeFrom);
    } catch (err) {
      failSend(err.message);
    }
  }

  function cancel() {
    cancelRequested = true;
    try { channel?.send(JSON.stringify({ t: 'cancel' })); } catch { /* 通道已断 */ }
    queue = [];
    queueIndex = 0;
    sendState = 'cancelled';
    setSend({ code: '', answer: '', phase: t('lan.phase.cancelled'), detail: '', pct: 0, busy: false, waiting: false, done: false, error: false });
    closeSession();
    log('INFO', t('lan.log.sendCancelled'));
  }

  function retry() {
    if (!directOrExplain()) return;
    if (isActiveSend()) return;
    if (!currentFile) { void generate(); return; }
    if (!queue.length) { queue = [currentFile]; queueIndex = 0; }
    sendState = 'idle';
    void startSend(currentFile).catch((err) => failSend(err.message));
  }

  // ── 接收端 ──
  function failRecv(message) {
    if (recvState === 'failed') return;
    recvState = 'failed';
    // 失败即取消待收尾等待：否则定时器到点会对着已失败的任务再跑一次判死。
    recvPendingDone = null;
    if (recvSettleTimer) { clearTimeout(recvSettleTimer); recvSettleTimer = null; }
    try { machine.fail(message); } catch { /* 已终态 */ }
    const received = incoming?.sink?.bytes || 0;
    setRecv({
      code: '', phase: t('lan.phase.failed'),
      detail: message + (received ? ` · ${t('lan.detail.received', { size: formatBytes(received) })}` : ''),
      pct: 0, busy: false, done: false,
    });
    /* 只收尾 legacy（#36 P1-2）：failRecv 属于 legacy 接收路径，
       旧实现无条件 closeSession() 会把 peer 正在写的 sink 一起关掉。 */
    closeSession(LEGACY_SESSION_KEY);
    log('ERROR', t('lan.log.recvFailed', { msg: message }));
  }

  async function finishReceive(expectedBytes, expectedDigest) {
    const current = incoming;
    if (!current) return;
    await writeChain;
    const sink = current.sink || await current.sinkReady;
    if (!sink) { failRecv(t('lan.err.sinkUnavailable')); return; }
    /* 落盘字节必须与 q_done 声明一致才允许收尾（#36 P1-2）。
       这是**最后一道同步闸门**：即使调用方忘了先过 guard，也不会 finalize 一个短包。
       缺失时不当失败处理 —— 末帧可能仍在攒批器/写链里，转「等待」由 recheck 放行。 */
    const declared = Number(expectedBytes) || 0;
    if (declared > 0) {
      if (sink.bytes > declared) {
        // 多于声明：包体异常（对端重发 / 身份错配）。删半成品并明确失败，绝不入库。
        try { channel?.send(JSON.stringify({ t: 'err', message: t('lan.err.verifyFailed', { msg: 'overflow' }) })); } catch { /* 通道已断 */ }
        partials.delete(current.fileId);
        void discardPartial(current.fileId);
        failRecv(t('lan.err.verifyFailed', { msg: `received ${sink.bytes} > declared ${declared}` }));
        return;
      }
      if (sink.bytes < declared) {
        /* 短包：**不得 finalize**。登记待收尾并等待末帧；末帧到达时由
           settleReceiveIfReady() 再次判定。超时仍未到齐 ⇒ 走 failRecv（方向安全）。 */
        recvPendingDone = {
          expectedBytes: declared,
          expectedDigest: String(expectedDigest || ''),
          taskId: String(current.fileId || ''),
        };
        armRecvSettleDeadline();
        dbg('recv pending done: bytes not aligned', { received: sink.bytes, declared });
        return;
      }
    }
    let blob = null;
    try {
      blob = await sink.finalize();
    } catch (err) {
      failRecv(t('lan.err.sinkFailed', { msg: err.message }));
      return;
    }

    /* digest 策略（设计二 3.3 选项 a）：≤512 MB 整块算 SHA-256，超限退字节核对 + digestChecked:false；
       摘要失败 catch 后降级不崩（既有语义）。流式方案需新 vendor（G-07），本版不落地。 */
    let digest = '';
    if (expectedBytes <= DIGEST_MAX_BYTES) {
      try { digest = await sha256Hex(new Uint8Array(await blob.arrayBuffer())); } catch (err) {
        dbg('digest failed', err?.message || String(err));
        digest = '';
      }
    }
    const verdict = verifyTransfer(
      { files: 1, bytes: expectedBytes, digest: expectedDigest },
      { files: 1, bytes: blob.size, digest },
    );
    dbg('recv verify', { expectedBytes, size: blob.size, digestChecked: Boolean(digest), ok: verdict.ok });
    if (!verdict.ok) {
      try { channel?.send(JSON.stringify({ t: 'err', message: verdict.reason })); } catch { /* 通道已断 */ }
      partials.delete(current.fileId);
      void discardPartial(current.fileId);
      failRecv(t('lan.err.verifyFailed', { msg: verdict.reason }));
      return;
    }

    // 先回执再断链：发送端靠这一帧结束「等待对端确认」。
    try { channel?.send(JSON.stringify({ t: 'ok', digest })); } catch { /* 通道已断 */ }

    try { machine.finish(); } catch { /* 已终态 */ }
    recvState = 'done';
    setRecv({
      offer: '', code: '',
      phase: verdict.digestChecked ? t('lan.phase.receivedMatch') : t('lan.phase.receivedSize'),
      detail: t('lan.detail.saving', { name: current.name }), pct: 100, busy: true, done: true,
    });
    incoming = null;
    pendingOffer = null;
    setRecvGuard(LEGACY_SESSION_KEY, null);
    recvPendingDone = null;
    if (recvSettleTimer) { clearTimeout(recvSettleTimer); recvSettleTimer = null; }
    closeSession(LEGACY_SESSION_KEY);

    try {
      if (typeof onReceive === 'function') await onReceive(blob, current.name, { deviceId: 'DEV-LEGACY', deviceLabel: 'LAN', receivedAt: Date.now() });
      // 仅在入库成功后才清理半成品：失败时保留 .part 与 partials，供重试续传。
      partials.delete(current.fileId);
      void discardPartial(current.fileId);
      setRecv({ detail: `${formatBytes(blob.size)}${verdict.digestChecked ? ` · ${t('lan.detail.digestMatch')}` : ''}`, busy: false });
      log('INFO', t('lan.log.recvDone', { name: current.name }));
    } catch (err) {
      setRecv({ phase: t('lan.phase.storeFailed'), detail: err.message, busy: false });
      log('ERROR', t('lan.log.storeFailed', { msg: err.message }));
    }
  }

  /**
   * 末帧晚于 `q_done` 到达时的放行点（#36 P1-2）。
   *
   * `createReceiveGuard.onDone()` 在字节未对齐时返回 `INCOMPLETE` 且**不 settle**；
   * 末帧随后到达，必须由接线层再判一次，否则这次传输永远停在「等待」。
   *
   * 两个关键细节（否则会退化成死等）：
   * 1. 先 `recvBatcher.flush()` 把仍在 pending 里的末帧入链，再 `await writeChain`；
   *    判定用 **sink 已落盘字节**而不是账本到达字节 —— 账本先于写盘，光看它会
   *    finalize 一个还没写完的 sink。
   * 2. 有界等待：`RECV_SETTLE_WAIT_MS` 内字节仍未到齐 ⇒ 明确失败并删半成品，
   *    绝不让 UI 停在「接收中」等一个永不到来的帧（L1-MR-7）。
   *
   * @returns {Promise<void>}
   */
  async function settleReceiveIfReady() {
    if (!recvPendingDone || recvSettleInflight) return;
    recvSettleInflight = true;
    try {
      recvBatcher.flush();
      /* 只等写链本身（它必然 settle：每批都有 catch）。**不要**在这里再套一层
         setTimeout 竞速 —— 每来一帧都会新建一个 15s 定时器，慢链路上会堆成雪崩。
         用户可见的上限由 armRecvSettleDeadline 的单个定时器负责。 */
      await writeChain;
      if (!recvPendingDone) return;
      const pending = recvPendingDone;
      const current = incoming;
      const sink = current ? (current.sink || await current.sinkReady) : null;
      const written = Number(sink?.bytes) || 0;
      if (written > pending.expectedBytes) {
        recvPendingDone = null;
        failRecv(t('lan.err.verifyFailed', { msg: `received ${written} > declared ${pending.expectedBytes}` }));
        return;
      }
      if (written < pending.expectedBytes) {
        // 还没到齐：下一个数据帧到达时会再次进入；兜底由 armRecvSettleDeadline 收口。
        return;
      }
      recvPendingDone = null;
      await finishReceive(pending.expectedBytes, pending.expectedDigest);
    } catch (err) {
      failRecv(err?.message || String(err));
    } finally {
      recvSettleInflight = false;
    }
  }

  /**
   * 给「q_done 已到、字节未齐」的等待装上硬上限（L1-MR-7）。
   * 超时仍未到齐 ⇒ 如实失败并删半成品，绝不当成功。
   */
  function armRecvSettleDeadline() {
    if (recvSettleTimer) clearTimeout(recvSettleTimer);
    recvSettleTimer = setTimeout(() => {
      recvSettleTimer = null;
      if (!recvPendingDone) return;
      const pending = recvPendingDone;
      recvPendingDone = null;
      const fileId = incoming?.fileId;
      if (fileId) { partials.delete(fileId); void discardPartial(fileId); }
      failRecv(t('lan.err.verifyTimeout'));
      dbg('recv settle timeout', pending);
    }, RECV_SETTLE_WAIT_MS);
  }

  const handleReceiverControl = (text, dc) => {
    let msg = null;
    try { msg = JSON.parse(text); } catch { return; }

    if (msg.t === 'meta') {
      const size = Number(msg.size) || 0;
      const fileId = msg.fileId || pendingOffer?.fileId || fileIdentity({ name: msg.name, size });
      const entry = {
        name: msg.name || pendingOffer?.name || 'received.zip',
        size,
        fileId,
        digest: typeof msg.digest === 'string' ? msg.digest : '',
        sink: null,
      };
      try { machine.openPickup({ total: size }); machine.connecting(); machine.start(); } catch { /* 已开过 */ }
      recvState = 'receiving';
      ackBytes = 0;
      ackAt = Date.now();
      lastRecvUiAt = 0;
      rateSamples = [{ t: Date.now(), b: 0 }];
      recvBatcher.reset(); // 新文件开始：清掉旧残留 pending，批计时器一并复位
      writeChain = Promise.resolve();
      incoming = entry;
      /* 新的一次接收 ⇒ 换一个新账本（#36 P1-2）。旧账本的计数绝不能带到新文件上，
         否则第一个数据帧就会被判「溢出」。 */
      setRecvGuard(LEGACY_SESSION_KEY, createReceiveGuard({ taskId: String(fileId) }));
      recvPendingDone = null;
      // 会话隔离：把本次接收的 sink 归属登记到 legacy，peer 一侧无法误关它。
      // 注意 sink 此刻还是 null（sinkReady 之后才有），所以下面 sinkReady 完成时**回填**。
      sessions.set(LEGACY_SESSION_KEY, {
        fileId: String(fileId),
        sink: null,
        sinkReady: null,
      });
      dbg('recv meta', { size, fileId, digest: Boolean(entry.digest) });
      setRecv({ phase: t('lan.phase.receiving'), pct: 0, detail: `${formatBytes(0)} / ${formatBytes(size)}`, busy: true, done: false });
      const existing = partials.get(fileId);
      // 数据帧可能先于 OPFS 打开就到达（实测首 8 块被丢）：用 sinkReady 让写链等待，
      // **绝不丢弃**——丢了就是残缺包且校验只报「摘要不一致」，根因被掩盖。
      entry.sinkReady = (async () => {
        entry.sink = existing || (await opfsSink(fileId)) || memorySink();
        partials.set(fileId, entry.sink);
        /* 回填会话登记里的 sink（#36 P1-2）：登记发生在 sink 存在之前，
           不回填的话 closeSession 的 onClose 拿到 null，sink 永远不会被关。
           同时校验 fileId：期间用户可能已经换了这一轮的接收对象。 */
        const registered = sessions.get(LEGACY_SESSION_KEY);
        if (registered && String(registered.fileId) === String(fileId)) registered.sink = entry.sink;
        dbg('recv sink', entry.sink.kind, entry.sink.bytes);
        setRecv({
          phase: entry.sink.bytes > 0 ? t('lan.phase.resuming') : t('lan.phase.receiving'),
          pct: progressPercent(entry.sink.bytes, size),
          detail: `${formatBytes(entry.sink.bytes)} / ${formatBytes(size)}`,
        });
        return entry.sink;
      })();
      entry.sinkReady.catch((err) => failRecv(t('lan.err.sinkFailed', { msg: err.message })));
      return;
    }

    if (msg.t === 'done' && incoming) {
      const expected = Number(msg.bytes) || incoming.size;
      dbg('recv done frame', expected);
      // 先同步 flush 最后一批（不满批的数据此刻入链），再等整条写链走完才 finalize/校验——
      // 保证 done 前所有字节都已落写，不会校验到残缺内容。
      recvBatcher.flush();
      /* 顺序判决走 core 的 createReceiveGuard（#36 P1-2）：
         · 字节已对齐 ⇒ COMPLETE，可以收尾；
         · q_done 早于末帧 ⇒ INCOMPLETE，**不得 finalize**，登记待收尾等末帧；
         · 多于声明 ⇒ OVERFLOW，明确失败。
         旧实现在这里直接 `writeChain.then(finishReceive)`，等于无条件收尾。 */
      const verdict = legacyRecvGuard()
        ? legacyRecvGuard().onDone({ bytes: expected, digest: msg.digest || incoming.digest })
        : { state: RECV_SETTLE.COMPLETE, canFinalize: true };
      if (verdict.state === RECV_SETTLE.INCOMPLETE) {
        recvPendingDone = {
          expectedBytes: expected,
          expectedDigest: msg.digest || incoming.digest || '',
          taskId: String(incoming.fileId || ''),
        };
        armRecvSettleDeadline();
        dbg('recv done early: waiting for final frames', verdict.missingBytes);
        // 末帧可能已在攒批器里（未满批）：立刻 flush 并再判一次，不要在慢链路上干等 8ms。
        void settleReceiveIfReady();
        return;
      }
      if (verdict.state === RECV_SETTLE.OVERFLOW) {
        partials.delete(incoming.fileId);
        void discardPartial(incoming.fileId);
        failRecv(t('lan.err.verifyFailed', { msg: 'overflow' }));
        return;
      }
      writeChain.then(() => finishReceive(expected, msg.digest || incoming.digest))
        .catch((err) => failRecv(err.message));
      return;
    }

    if (msg.t === 'cancel') {
      if (incoming?.sink) partials.set(incoming.fileId, incoming.sink);
      failRecv(t('lan.err.peerCancelled'));
    }
  };

  function bindReceiverChannel(dc) {
    dc.onopen = () => { if (recvState === 'connecting') setRecv({ phase: t('lan.phase.connectedWait'), detail: '' }); };
    dc.onclose = () => { if (recvState === 'receiving') failRecv(t('lan.err.channelClosed')); };
    dc.onerror = () => { if (recvState === 'receiving') failRecv(t('lan.err.channelError')); };
    dc.onmessage = (event) => {
      if (typeof event.data === 'string') { handleReceiverControl(event.data, dc); return; }
      if (!incoming) return;
      const chunk = event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : new Uint8Array(event.data?.buffer || event.data || []);
      /* 每个数据帧先记账（#36 P1-2）：账本按**到达字节**累计，finalize 前用它对齐
         q_done 声明的总量。放在 push 之前，保证「末帧到达」这一事实先于任何异步写盘被记录。 */
      legacyRecvGuard()?.onChunk(chunk.byteLength);
      // 攒批入口（设计二 3.1）：块进 pending，凑满 1 MiB 或 30ms 到点由 onFlush 挂上写链——
      // write 调用 ÷16、链上任务数 = 批数，内存上界 = pending(≤1 MiB+1 块) + 在飞批 ≤2。
      recvBatcher.push(chunk);
      /* q_done 早于末帧的竞态：末帧此刻才到 ⇒ 写链跑完后必须再判一次，
         否则这条传输会永远停在「已等待」而没有任何人放行。 */
      if (recvPendingDone) {
        recvBatcher.flush();
        writeChain.then(() => settleReceiveIfReady()).catch((err) => failRecv(err?.message || String(err)));
      }
    };
  }

  async function acceptOffer(code) {
    if (!directOrExplain()) return;
    /* 跨模式互斥（#36 P1-2 旁证）：`lanMode` 旧实现只赋值、全仓零读取 ⇒ 模式开关是死控件。
       现在 legacy 入口在**对等模式仍有在途接收**时直接拒绝：否则 legacy 会把共享的
       `incoming` 置空、把 peer 正在写的会话打断（用户看到「接收莫名其妙没了」）。
       文案复用既有的 receivingBusy（语义正是「正在接收，请先放弃当前任务」），不新增 i18n 键。 */
    if (recvState === 'connecting' || recvState === 'receiving') { toast(t('lan.toast.receivingBusy')); return; }
    if (lanMode !== 'legacy' && isPeerReceiving()) { toast(t('lan.toast.receivingBusy')); return; }
    const text = String(code || '').trim();
    if (!text) { toast(t('lan.toast.pasteCode')); return; }

    closeSession(LEGACY_SESSION_KEY);
    machine = createTransferMachine();
    recvState = 'connecting';
    incoming = null;
    pendingOffer = null;
    setRecvGuard(LEGACY_SESSION_KEY, null);
    recvPendingDone = null;
    if (recvSettleTimer) { clearTimeout(recvSettleTimer); recvSettleTimer = null; }
    setRecv({ offer: text, code: '', phase: t('lan.phase.parsingCode'), detail: '', pct: 0, busy: true, done: false });

    let payload = null;
    try {
      payload = readSignalPayload(await decodePickupCode(text));
    } catch (err) {
      failRecv(err.message);
      return;
    }
    if (payload.role !== 'offer') { failRecv(t('lan.err.notPickupCode')); return; }

    const fileId = payload.fileId || fileIdentity(payload.file || {});
    const resumeFrom = partials.get(fileId)?.bytes || await partialBytes(fileId);
    pendingOffer = { fileId, size: Number(payload.file?.size) || 0, name: payload.file?.name || 'received.zip' };

    const local = new RTCPeerConnection(resolveRtcIceServers(readRtcNetworkConfig()));
    pc = local;
    bindConnection(local, failRecv);
    local.ondatachannel = (event) => {
      channel = event.channel;
      channel.binaryType = 'arraybuffer';
      bindReceiverChannel(channel);
    };

    try {
      await withTimeout(
        local.setRemoteDescription({ type: 'offer', sdp: payload.sdp }),
        12_000,
        t('lan.label.applyCode'),
      );
      const answer = await local.createAnswer();
      await local.setLocalDescription(answer);
      await waitIceComplete(local);
      await ensureQrReady();
      if (recvState !== 'connecting') return;
      const code2 = await encodePickupCode(buildSignalPayload({
        role: 'answer',
        sdp: local.localDescription.sdp,
        fileId,
        resumeFrom,
      }));
      setRecv({
        code: code2,
        phase: resumeFrom > 0 ? t('lan.phase.answerResume') : t('lan.phase.answer'),
        detail: `${pendingOffer.name} · ${formatBytes(pendingOffer.size)}${resumeFrom > 0 ? ` · ${t('lan.detail.resume', { size: formatBytes(resumeFrom) })}` : ''}`,
        pct: progressPercent(resumeFrom, pendingOffer.size),
        busy: true,
      });
      log('INFO', t('lan.log.answerReady', { name: pendingOffer.name }));
    } catch (err) {
      failRecv(err.message);
    }
  }

  async function abandon() {
    const fileId = incoming?.fileId || pendingOffer?.fileId;
    closeSession(LEGACY_SESSION_KEY);
    incoming = null;
    pendingOffer = null;
    setRecvGuard(LEGACY_SESSION_KEY, null);
    recvPendingDone = null;
    if (recvSettleTimer) { clearTimeout(recvSettleTimer); recvSettleTimer = null; }
    recvState = 'idle';
    if (fileId) {
      partials.delete(fileId);
      await discardPartial(fileId);
    }
    setRecv({ offer: '', code: '', phase: t('lan.phase.abandoned'), detail: '', pct: 0, busy: false, done: false });
    log('INFO', t('lan.log.abandoned'));
  }

  // ── P0 局域网对等长连接队列运行时 ──
  let lanMode = 'peer';
  const peerManager = createPeerQueueManager();
  let peerPc = null;
  let peerDc = null;
  let peerPingTimer = null;
  let peerSending = false;

  const setPeer = (patch) => view.setLan({ peer: patch });

  /* 定向补漏定时器句柄：同一时刻只允许一个，避免多次 finally 叠加成轮询。 */
  let peerPumpTimer = null;
  function schedulePeerPump(delayMs) {
    if (peerPumpTimer) clearTimeout(peerPumpTimer);
    peerPumpTimer = setTimeout(() => {
      peerPumpTimer = null;
      void pumpPeerQueue();
    }, Math.max(0, Number(delayMs) || 0));
  }
  function cancelPeerPump() {
    if (peerPumpTimer) { clearTimeout(peerPumpTimer); peerPumpTimer = null; }
  }

  function stopPeerPing() {
    if (peerPingTimer) { clearInterval(peerPingTimer); peerPingTimer = null; }
  }

  function startPeerPing() {
    stopPeerPing();
    peerPingTimer = setInterval(() => {
      if (peerDc && peerDc.readyState === 'open') {
        try {
          peerDc.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
        } catch { /* 连接波动 */ }
      }
    }, 3000);
  }

  let lastPeerUiAt = 0;
  function syncPeerUiThrottled() {
    const now = Date.now();
    if (now - lastPeerUiAt < UI_THROTTLE_MS) return;
    lastPeerUiAt = now;
    syncPeerUi();
  }

  function syncPeerUi() {
    lastPeerUiAt = Date.now();
    const s = peerManager.getState();
    const queueItems = [
      ...s.sendQueue.map((item) => ({ ...item, dir: 'send' })),
      ...s.recvQueue.map((item) => ({ ...item, dir: 'recv' })),
    ];
    let active = null;
    if (s.currentSending) {
      active = {
        dir: 'send',
        name: s.currentSending.name,
        pct: s.currentSending.progress || 0,
        detail: s.currentSending.detail || '',
      };
    } else if (s.currentReceiving) {
      active = {
        dir: 'recv',
        name: s.currentReceiving.name,
        pct: s.currentReceiving.progress || 0,
        detail: s.currentReceiving.detail || '',
      };
    }
    const connectedPeers = peerHub.listPeers().filter((p) => p.status === 'connected');
    setPeer({
      connected: s.connState === PEER_CONN_STATES.CONNECTED || connectedPeers.length > 0,
      rtt: s.rtt,
      active,
      queue: queueItems,
      localDevice,
      peers: peerHub.listPeers(),
    });
  }

  function bindPeerChannel(dc) {
    peerDc = dc;
    let channelDeviceId = 'DEV-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    let channelDeviceLabel = channelDeviceId;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;

    dc.onopen = () => {
      peerChannels.set(channelDeviceId, { dc, pc: peerPc });
      peerHub.upsertPeer({ deviceId: channelDeviceId, label: channelDeviceLabel, status: 'connected' });
      try { dc.send(JSON.stringify({ t: 'hello', deviceId: localDevice.deviceId, deviceLabel: localDevice.label })); } catch {}
      peerManager.setConnState(PEER_CONN_STATES.CONNECTED);
      startPeerPing();
      syncPeerUi();
      log('SUCCESS', t('lan.log.peerEstablished'));
      toast(t('lan.toast.peerReady'));
      // 事件驱动一次 kick：连接就绪即把积压队列推起来（替代原先的 100ms 轮询）。
      void pumpPeerQueue();
      // 连接建立时刷新「可复用半成品」清单，让用户能继续或丢弃旧残留。
      void refreshPartialsUi();
    };

    dc.onclose = () => {
      peerChannels.delete(channelDeviceId);
      peerHub.setPeerStatus(channelDeviceId, 'disconnected');
      if (peerChannels.size === 0) {
        stopPeerPing();
        cancelPeerPump();
        peerManager.setConnState(PEER_CONN_STATES.DISCONNECTED);
      }
      syncPeerUi();
      log('WARN', t('lan.log.peerClosed'));
    };

    dc.onerror = (err) => {
      /* 2026-11-19：原先只有 dbg()，而 dbg 仅在 localStorage lan-debug=1 时输出，
         生产环境通道错误完全不可见（静默失败）。现在同时入日志与界面提示。
         与 onclose 对齐：停心跳、置失败态、刷新 UI，避免错误后仍显示在线。 */
      dbg('peer dc error', err);
      stopPeerPing();
      cancelPeerPump();
      peerManager.setConnState(PEER_CONN_STATES.FAILED);
      syncPeerUi();
      log('ERROR', t('lan.err.channelError'));
      toast(t('lan.err.channelError'));
    };

    dc.onmessage = async (event) => {
      if (event.data instanceof ArrayBuffer) {
        /* 没有在途接收任务时**不得**记账：否则字节会被计入别的任务，
           进度与落盘错位（与 startReceive 守卫要防的是同一类问题）。 */
        if (!incoming) { dbg('peer chunk dropped: no incoming', event.data.byteLength); return; }
        const chunk = new Uint8Array(event.data);
        // peer 独立账本记账（#36 P1-2）：不能记到 legacy 的账本上，否则两边字节互相污染。
        peerRecvGuard()?.onChunk(chunk.byteLength);
        recvBatcher.push(chunk);
        peerManager.advanceReceive(chunk.byteLength);
        syncPeerUiThrottled();
        return;
      }
      if (typeof event.data !== 'string') return;
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { return; }

      if (msg.t === 'hello' && msg.deviceId) {
        const nextId = String(msg.deviceId).trim();
        const nextLabel = String(msg.deviceLabel || nextId).trim();
        if (nextId && nextId !== channelDeviceId) {
          const prevEntry = peerChannels.get(channelDeviceId);
          peerChannels.delete(channelDeviceId);
          peerHub.removePeer(channelDeviceId);
          channelDeviceId = nextId;
          if (prevEntry) peerChannels.set(channelDeviceId, prevEntry);
        }
        channelDeviceLabel = nextLabel;
        peerHub.upsertPeer({ deviceId: channelDeviceId, label: channelDeviceLabel, status: 'connected' });
        syncPeerUi();
        return;
      }
      if (msg.t === 'ping') {
        try { dc.send(JSON.stringify({ t: 'pong', ts: msg.ts })); } catch {}
        return;
      }
      if (msg.t === 'pong') {
        const rtt = Math.max(1, Date.now() - Number(msg.ts || 0));
        peerManager.setRtt(rtt);
        syncPeerUi();
        return;
      }
      if (msg.t === 'q_meta') {
        /* 2026-12-06（审计 A.1 第 79-87 行）：core 层的重入保护必须在接线层兑现。
           旧实现直接拿返回值当正常任务用：rejected 对象照样记日志、照样覆盖 incoming、
           照样回 q_ready ⇒ 在途接收被静默丢弃、进度与落盘错位。现在先判 rejected，
           回 q_busy 让对端重排，本端一律不动 incoming。 */
        const task = peerManager.startReceive(msg);
        if (task?.rejected) {
          try { dc.send(JSON.stringify({ t: 'q_busy', taskId: msg.taskId, active: task.activeTaskId })); } catch { /* 通道已断 */ }
          log('WARN', t('lan.log.recvBusy', { name: task.name, active: task.activeTaskId }));
          syncPeerUi();
          return;
        }
        /* 跨通道互斥（#36 P1-2）：legacy 正在收同一个包时，peer 也来抢同一份字节流。
           攒批器是共享的 ⇒ 两边的块会被拼进同一个 sink（包体错乱）。此时回 q_busy，
           让对端稍后重排；本端不动 legacy 的 in-flight 状态。 */
        if (legacyReceiving()) {
          try { dc.send(JSON.stringify({ t: 'q_busy', taskId: msg.taskId, active: 'legacy' })); } catch { /* 通道已断 */ }
          peerManager.finishReceive(false, t('lan.toast.receivingBusy'));
          log('WARN', t('lan.log.recvBusy', { name: task.name, active: 'legacy' }));
          syncPeerUi();
          return;
        }
        log('INFO', t('lan.log.recvStart', { name: task.name, size: formatBytes(task.size) }));
        const fileId = String(msg.fileId || msg.taskId);
        /* 同 taskId 重发元数据（幂等）：core 返回的是**进行中的原任务**。
           此时绝不能重建 incoming / 重开 sink——那会把已写入的字节截断或错位。
           只需重发一次 q_ready，让对端拿到当前起点。
           ⚠ 这条判定必须在任何 reset 之前：否则重发的 q_meta 会把在途 pending 丢掉。 */
        if (incoming && String(incoming.fileId) === fileId) {
          const resumeFromNow = Number(peerManager.getState().currentReceiving?.receivedBytes) || 0;
          try { dc.send(JSON.stringify({ t: 'q_ready', taskId: msg.taskId, resumeFrom: resumeFromNow })); } catch { /* 通道已断 */ }
          dbg('recv meta repeated (idempotent)', fileId, resumeFromNow);
          syncPeerUi();
          return;
        }
        /* 新的一次 peer 接收：清掉攒批器里的旧残留，绝不让上一包的尾块拼进新包。
           只 reset 攒批器，**不重置** writeChain（它必然已 settle；重置反而会丢掉
           旧任务最后一批的完成回调）。 */
        recvBatcher.reset();
        /* 续传协商：只有当对端声明的是**同一个稳定 fileId**、且 .part 未超出声明体积时，
           才复用已有字节。否则一律 0 起点 + 截断重写——绝不允许「旧 100MB + 新整包」翻倍。
           注意：incoming 必须**同步**赋值，续传判定放在 sinkReady 里异步做；
           否则旧版对端在 q_ready 前就发数据时，攒批器会因 incoming 为空而丢块。 */
        const entry = {
          fileId,
          name: task.name,
          size: task.size,
          digest: typeof msg.digest === 'string' ? msg.digest : '',
          resumeFrom: 0,
          sink: null,
          sinkReady: null,
        };
        entry.sinkReady = (async () => {
          let resumeFrom = 0;
          try {
            const partBytes = await partialBytes(fileId);
            const declared = Number(msg.size) || 0;
            /* **显式能力协商**：只有对端声明 `resume:true`（本版本新增）才允许续传。
               旧版发送端不会处理 q_ready，永远从 0 开始发；此时若本端按 .part 末尾追加，
               就会得到「旧 100MB + 新整包」的翻倍文件。故缺省一律 0 起点 + 截断重写。 */
            if (msg.resume === true && partBytes > 0 && declared > 0 && partBytes <= declared) {
              resumeFrom = partBytes;
            } else if (partBytes > 0) {
              await discardPartial(fileId); // 身份不符/长度异常/对端不支持续传：清掉残留
            }
          } catch { resumeFrom = 0; }
          const sink = (await opfsSink(fileId, { append: resumeFrom > 0 })) || memorySink();
          entry.sink = sink;
          entry.resumeFrom = resumeFrom;
          /* 进度账本与落盘同源：续传起点要计入已收字节，否则 UI 从 0% 起跳、
             q_ready 回报的起点也与界面不一致。 */
          if (resumeFrom > 0) {
            try { peerManager.advanceReceive(resumeFrom); } catch { /* 任务已终态 */ }
            log('INFO', t('lan.log.resumeFrom', { size: formatBytes(resumeFrom) }));
          }
          // 回 q_ready 时带上真实起点：发送端据此设置 offset，而不是自行猜。
          try { dc.send(JSON.stringify({ t: 'q_ready', taskId: msg.taskId, resumeFrom })); } catch { /* 通道已断 */ }
          return sink;
        })();
        entry.sinkReady.catch((err) => {
          const m = t('lan.err.sinkFailed', { msg: err?.message || String(err) });
          try { dc.send(JSON.stringify({ t: 'q_err', taskId: msg.taskId, code: 'sink-failed' })); } catch { /* 通道已断 */ }
          peerManager.finishReceive(false, m);
          partials.delete(fileId);
          incoming = null;
          syncPeerUi();
          log('ERROR', m);
          toast(m);
        });
        incoming = entry;
        /* peer 侧独立账本（#36 P1-2）：与 legacy 分开计数，互不污染。
           先建账本再赋值 incoming —— 数据帧可能在同一个事件循环里紧接着到达。 */
        setRecvGuard(PEER_SESSION_KEY, createReceiveGuard({ taskId: String(fileId) }));
        // 会话隔离：peer 的 sink 归属 peer，legacy 收尾时无法误关它。
        sessions.set(PEER_SESSION_KEY, { fileId: String(fileId), sink: null, sinkReady: entry.sinkReady });
        void (async () => {
          try {
            const sink = await entry.sinkReady;
            const registered = sessions.get(PEER_SESSION_KEY);
            if (registered && registered.fileId === String(fileId)) registered.sink = sink;
          } catch { /* sink 失败由 entry.sinkReady.catch 分支统一处理 */ }
        })();
        // 侧车元数据：让「可复用半成品」清单能显示人看得懂的 name+size。
        void writePartialMeta(fileId, { name: task.name, size: task.size, taskId: msg.taskId });
        syncPeerUi();
        return;
      }
      if (msg.t === 'q_done') {
        /* 2026-11-19：本条 onmessage 是 async，finalize() 与 onReceive() 抛错会变成
           未处理的 Promise rejection——用户侧表现为「接收莫名其妙没了」。整段兜住。

           2026-12-06（审计 A.1 第 67-72 行）：peer 模式此前**没有任何摘要校验**，
           DataChannel 挡得住丢包、挡不住「写盘截断/配额静默短写」。现在 finalize
           后算接收端 SHA-256 与 q_meta 声明值比对；不一致 ⇒ 删半成品 + 回 q_err +
           本地明确报错，**绝不调用 onReceive**（不让坏包入库冒充成功）。 */
        const current = incoming;
        const taskId = String(msg.taskId || current?.fileId || '');
        try {
          recvBatcher.flush();
          await writeChain;
          /* 顺序判决（#36 P1-2）：peer 侧此前同样是无条件 finalize。
             现在先用 core 的守卫判定「账本字节 === q_done 声明」：
             · INCOMPLETE（q_done 早于末帧）⇒ **绝不 finalize**，明确回 q_err 并本地失败
               （peer 是长连接，没有「等末帧」的第二次机会时不能把半成品当成品；
               若末帧真的还在途，它会在 finalize 之前把写入补完 —— 但账本已不等，
               继续等只会让两端都停在半路，故按失败处理并让对端重发该包）；
             · OVERFLOW ⇒ 明确失败，绝不入库。 */
          if (current && peerRecvGuard()) {
            const guardVerdict = peerRecvGuard().onDone({
              bytes: Number(msg.bytes) || Number(current.size) || 0,
              digest: String(msg.digest || current.digest || ''),
            });
            if (guardVerdict.state !== RECV_SETTLE.COMPLETE) {
              const reason = t('lan.err.verifyFailed', {
                msg: `${guardVerdict.state} (${guardVerdict.receivedBytes}/${guardVerdict.expectedBytes})`,
              });
              try { dc.send(JSON.stringify({ t: 'q_err', taskId, code: 'incomplete', message: reason })); } catch { /* 通道已断 */ }
              peerManager.finishReceive(false, reason);
              partials.delete(current.fileId);
              void discardPartial(current.fileId);
              incoming = null;
              sessions.detach(PEER_SESSION_KEY);
              sessions.close(PEER_SESSION_KEY);
              syncPeerUi();
              log('ERROR', t('lan.log.recvVerifyFailed', { name: current.name, msg: reason }));
              toast(reason);
              return;
            }
          }
          if (current) {
            const sink = current.sink || await current.sinkReady;
            const blob = await sink.finalize();
            /* 期望值以 q_done 为准（它与实际发送循环同源），缺失时回落 q_meta 声明值。
               两者都只用于核对，不改变任务记录本身。 */
            const expectedBytes = Number(msg.bytes) || Number(current.size) || 0;
            const expectedDigest = String(msg.digest || current.digest || '');
            let actualDigest = '';
            // 与 legacy 同一判据：超 DIGEST_MAX_BYTES 两端都不算摘要，只核字节数，
            // 并在 UI 显式标注「超限未校验」，不谎称做过摘要。
            const limitExceeded = expectedBytes > DIGEST_MAX_BYTES;
            if (!limitExceeded) {
              try {
                actualDigest = await sha256Hex(new Uint8Array(await blob.arrayBuffer()));
              } catch (err) {
                dbg('recv digest failed', err?.message || String(err));
                actualDigest = '';
              }
            }
            const verdict = verifyTransfer(
              { files: 1, bytes: expectedBytes, digest: expectedDigest },
              { files: 1, bytes: blob.size, digest: actualDigest },
            );
            dbg('peer recv verify', {
              expectedBytes, size: blob.size, digestChecked: verdict.digestChecked, ok: verdict.ok,
            });
            if (!verdict.ok) {
              /* 内容已确定不可信：删半成品（留着只会被下次误复用），回 q_err 让对端停止重试。 */
              try { dc.send(JSON.stringify({ t: 'q_err', taskId, code: 'digest-mismatch', message: verdict.reason })); } catch { /* 通道已断 */ }
              peerManager.finishReceive(false, verdict.reason);
              partials.delete(current.fileId);
              void discardPartial(current.fileId);
              incoming = null;
              syncPeerUi();
              const reason = t('lan.err.verifyFailed', { msg: verdict.reason });
              log('ERROR', t('lan.log.recvVerifyFailed', { name: current.name, msg: verdict.reason }));
              toast(reason);
              return;
            }
            log('SUCCESS', t('lan.log.recvComplete', { name: current.name }));
            peerManager.finishReceive(true);
            /* 诚实标注分三种，互不冒充：
               · 超限（>DIGEST_MAX_BYTES）⇒「超限未校验（仅比对字节数）」；
               · 摘要不可用（crypto.subtle 缺失 / 计算失败）⇒「仅核对大小」；
               · 真做过摘要比对 ⇒「摘要一致」。 */
            const verifyMode = limitExceeded ? 'over-limit'
              : (verdict.digestChecked ? 'digest' : 'size-only');
            try {
              dc.send(JSON.stringify({
                t: 'q_ok',
                taskId,
                // 语义化字段：发送端据此显示准确的终态，不用猜。
                verifyMode,
                digestChecked: verdict.digestChecked,
              }));
            } catch { /* 通道已断 */ }
            // 收尾后清掉 peer 会话登记与账本：否则下一次 q_meta 会带着上一包的字节数。
            setRecvGuard(PEER_SESSION_KEY, null);
            sessions.detach(PEER_SESSION_KEY);
            sessions.close(PEER_SESSION_KEY);
            incoming = null;
            syncPeerUi();
            // 必须先等 onReceive 读完 blob 再删 OPFS .part：blob 可能是懒句柄，提前删除会导致入库失败。
            try {
              if (typeof onReceive === 'function') await onReceive(blob, current.name, { deviceId: channelDeviceId, deviceLabel: channelDeviceLabel, receivedAt: Date.now() });
              partials.delete(current.fileId);
              void discardPartial(current.fileId);
              const digestLabel = verifyMode === 'over-limit' ? t('lan.detail.digestSkippedOverLimit')
                : (verifyMode === 'digest' ? t('lan.detail.digestMatch') : t('lan.detail.sizeOnly'));
              const doneDetail = `${formatBytes(blob.size)} · ${digestLabel}`;
              log('INFO', t('lan.log.recvVerified', { name: current.name, detail: doneDetail }));
              toast(doneDetail);
            } catch (storeErr) {
              log('ERROR', t('lan.log.storeFailed', { msg: storeErr?.message || String(storeErr) }));
              toast(t('lan.log.storeFailed', { msg: storeErr?.message || String(storeErr) }));
            }
          }
        } catch (err) {
          log('ERROR', t('lan.err.sinkFailed', { msg: err?.message || String(err) }));
          toast(t('lan.err.sinkFailed', { msg: err?.message || String(err) }));
          try { dc.send(JSON.stringify({ t: 'q_err', taskId, code: 'sink-failed' })); } catch { /* 通道已断 */ }
          peerManager.finishReceive(false, err?.message || String(err));
          incoming = null;
          syncPeerUi();
        }
        return;
      }
      if (msg.t === 'q_busy') {
        /* 对端已有在途接收：把任务退回队列稍后重试，**不是失败**，也不继续灌数据。 */
        const id = String(msg.taskId || '');
        const requeued = peerManager.requeueSend(id, PEER_BUSY_BACKOFF_MS);
        if (requeued) {
          log('WARN', t('lan.log.peerBusy', { name: requeued.name, active: String(msg.active || '—') }));
          toast(t('lan.toast.peerBusyRequeued'));
        }
        syncPeerUi();
        return;
      }
      if (msg.t === 'q_err') {
        /* 对端核对失败/落盘失败：本任务标失败并给可读原因，绝不无限重试。 */
        const id = String(msg.taskId || '');
        const code = String(msg.code || '');
        const reason = code === 'digest-mismatch'
          ? t('lan.err.peerDigestMismatch')
          : (msg.message ? t('lan.err.verifyFailed', { msg: String(msg.message) }) : t('lan.err.peerVerifyFailed'));
        const failed = peerManager.failSend(id, reason);
        if (failed) {
          log('ERROR', t('lan.log.sendFailed', { msg: reason }));
          toast(t('lan.toast.sendFailed', { msg: reason }));
        }
        syncPeerUi();
        return;
      }
      if (msg.t === 'q_ok') {
        /* 对端校验通过。任务此时已由 finishSend 标 done，
           这里只补一条可核验的终态日志——**不**把 done 再改写，避免状态回退。
           校验模式由对端明确给出（verifyMode），本端不猜。 */
        const id = String(msg.taskId || '');
        const done = peerManager.getState().sendQueue.find((t) => t.id === id);
        const mode = msg.verifyMode === 'over-limit' ? t('lan.detail.digestSkippedOverLimit')
          : (msg.verifyMode === 'size-only' ? t('lan.detail.sizeOnly') : t('lan.detail.digestMatch'));
        log('SUCCESS', t('lan.log.peerVerified', { name: done?.name || '', mode }));
        return;
      }
      if (msg.t === 'q_turn') {
        peerManager.takeTurn();
        void pumpPeerQueue();
        return;
      }
    };
  }

  /**
   * 对等连接传输层失败（ICE 失败 / 不可恢复的断链）。
   *
   * 与 legacy 的 failSend/failRecv 分开：对等模式的失败是**连接级**的，
   * 要停心跳、清连接态、把在途任务退回队列，并把可操作建议显示给用户。
   * `message` 由 bindConnection 组装（含「同一二层网段 / 关 AP 隔离」建议）。
   */
  function peerTransportFail(message) {
    const msg = String(message || t('lan.err.connectFailed'));
    stopPeerPing();
    cancelPeerPump();
    // 已失败的 pc 不再保留：留着会让下一次 generate/connect 误判「还有会话」。
    try { peerDc?.close(); } catch { /* 已关闭 */ }
    try { peerPc?.close(); } catch { /* 已关闭 */ }
    peerDc = null;
    peerPc = null;
    peerManager.setConnState(PEER_CONN_STATES.FAILED);
    setPeer({
      connected: false,
      code: '',
      active: null,
      tip: msg,
      error: true,
    });
    syncPeerUi();
    log('ERROR', t('lan.log.connectFailed', { msg }));
    toast(msg);
  }

  const ROOM_CODE_RE = /^[A-Z0-9]{4,12}$/i;
  let roomPollTimer = null;
  function clearRoomPoll() {
    if (roomPollTimer) {
      clearInterval(roomPollTimer);
      roomPollTimer = null;
    }
  }

  async function peerGenerate() {
    try {
      /* 2026-11-19：与 generate/applyAnswer/retry/acceptOffer 对齐，补能力门禁——
         非安全上下文下给出干净原因，而不是抛通用 createOffer 失败。 */
      if (!directOrExplain()) return;
      peerDisconnect();
      /* 生成期间给即时反馈：步骤最长可等 waitIceComplete 的 6 秒，
         原先全程零变化，用户无法区分「处理中」与「坏了」。 */
      setPeer({ code: '', codeKind: '', tip: t('lan.peer.generating') });
      const local = new RTCPeerConnection(resolveRtcIceServers(readRtcNetworkConfig()));
      peerPc = local;
      // 2026-12-06：对等模式此前**没有**绑定连接级失败处理，ICE 失败时静默无提示。
      // 现在接同一套：restartIce 试一次 → 仍失败则给「同一二层网段 / 关 AP 隔离」建议。
      bindConnection(local, peerTransportFail, { isCurrent: () => peerPc === local });
      const dc = local.createDataChannel('stpt-peer', { ordered: true });
      bindPeerChannel(dc);

      const offer = await local.createOffer();
      await local.setLocalDescription(offer);
      const iceDone = await waitIceComplete(local);

      const code = await encodePickupCode(buildPeerSignalPayload({
        role: 'peer_offer',
        sdp: local.localDescription.sdp,
      }));
      const netCfg = readRtcNetworkConfig();
      if (netCfg.signalingUrl) {
        try {
          const { roomCode } = await createSignalingRoom(netCfg.signalingUrl, code);
          setPeer({ code: roomCode, codeKind: 'room', tip: t('lan.peer.roomWaitingTip', { code: roomCode }) });
          log('INFO', t('lan.log.codeGenerated'));
          const startedAt = Date.now();
          clearRoomPoll();
          roomPollTimer = setInterval(async () => {
            if (peerPc !== local || Date.now() - startedAt > 600000) {
              clearRoomPoll();
              return;
            }
            try {
              const room = await fetchSignalingRoom(netCfg.signalingUrl, roomCode);
              if (room?.answerCode && peerPc === local) {
                clearRoomPoll();
                const ansPayload = await decodePickupCode(room.answerCode);
                await local.setRemoteDescription({ type: 'answer', sdp: ansPayload.sdp });
                setPeer({ tip: t('lan.peer.connectingTip') });
                log('INFO', t('lan.log.connectingPeer'));
              }
            } catch { /* retry on next poll */ }
          }, 2000);
          return;
        } catch (sigErr) {
          log('WARN', String(sigErr?.message || sigErr));
        }
      }
      setPeer({ code, codeKind: 'offer', tip: iceDone ? t('lan.peer.codeGeneratedTip') : t('lan.peer.codeGeneratedNoIce') });
      log('INFO', t('lan.log.codeGenerated'));
      if (!iceDone) log('WARN', t('lan.err.iceIncomplete'));
    } catch (err) {
      // 生成失败时清理已建但可能半开的对等连接，避免残留 pc/dc。
      peerDisconnect();
      log('ERROR', t('lan.log.generateFailed', { msg: err.message }));
      toast(t('lan.log.generateFailed', { msg: err.message }));
    }
  }

  async function peerConnect(rawCode) {
    const text = String(rawCode || '').trim();
    if (!text) {
      toast(t('lan.toast.pastePeerCode'));
      return;
    }
    try {
      if (!directOrExplain()) return;
      let joinedRoomCode = '';
      let effectiveText = text;
      const netCfg = readRtcNetworkConfig();
      if (ROOM_CODE_RE.test(text)) {
        if (!netCfg.signalingUrl) throw new Error(t('lan.err.noSignalingUrl'));
        joinedRoomCode = text.toUpperCase();
        const room = await fetchSignalingRoom(netCfg.signalingUrl, joinedRoomCode);
        if (!room?.offerCode) throw new Error(t('lan.err.badCode'));
        effectiveText = room.offerCode;
      }
      const payload = await decodePickupCode(effectiveText);
      const isOffer = payload.role === 'peer_offer' || payload.role === 'offer';
      const isAnswer = payload.role === 'peer_answer' || payload.role === 'answer';

      if (isOffer) {
        peerDisconnect();
        const local = new RTCPeerConnection(resolveRtcIceServers(readRtcNetworkConfig()));
        peerPc = local;
        bindConnection(local, peerTransportFail, { isCurrent: () => peerPc === local });
        local.ondatachannel = (e) => bindPeerChannel(e.channel);

        await local.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
        const answer = await local.createAnswer();
        await local.setLocalDescription(answer);
        await waitIceComplete(local);

        const answerCode = await encodePickupCode(buildPeerSignalPayload({
          role: 'peer_answer',
          sdp: local.localDescription.sdp,
        }));
        if (joinedRoomCode && netCfg.signalingUrl) {
          await submitSignalingAnswer(netCfg.signalingUrl, joinedRoomCode, answerCode);
          setPeer({ code: '', codeKind: '', tip: t('lan.peer.roomJoinedTip', { code: joinedRoomCode }) });
          log('INFO', t('lan.log.connectingPeer'));
          toast(t('lan.peer.roomJoinedTip', { code: joinedRoomCode }));
        } else {
          setPeer({ code: answerCode, codeKind: 'answer', tip: t('lan.peer.answerTip') });
          log('INFO', t('lan.log.answerGenerated'));
          toast(t('lan.toast.answerGenerated'));
        }
      } else if (isAnswer) {
        if (!peerPc) {
          throw new Error(t('lan.err.noPendingSession'));
        }
        await peerPc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
        setPeer({ tip: t('lan.peer.connectingTip') });
        log('INFO', t('lan.log.connectingPeer'));
      } else {
        throw new Error(t('lan.err.badCode'));
      }
    } catch (err) {
      // 连接失败时清理已建但可能半开的对等连接，避免残留 pc/dc。
      peerDisconnect();
      log('ERROR', t('lan.log.connectFailed', { msg: err.message }));
      toast(t('lan.log.connectFailed', { msg: err.message }));
    }
  }

  /**
   * 半成品清单容器。
   *
   * 模板与样式不在本文件职责内（`workbench-template.js` / `style.css` 归别人），
   * 故复用既有 `.lan-peer-queue-card` 外观，在运行时挂进对等面板一次，之后只更新内容。
   * 宿主锚点一律不碰（只写本插件自己的容器）。
   */
  function ensurePartialsBox() {
    if (typeof document === 'undefined') return null;
    const host = document.getElementById('lan-peer-connected');
    if (!host) return null;
    let box = document.getElementById('lan-peer-partials');
    if (!box) {
      box = document.createElement('div');
      box.id = 'lan-peer-partials';
      box.className = 'lan-peer-queue-card';
      host.appendChild(box);
    }
    return box;
  }

  /**
   * 刷新「可复用半成品」清单（2026-12-06 审计 A.1 第 73-78 行）。
   *
   * 旧行为：断链遗留的 `.part` 永不回收、也无入口，长期占 OPFS 配额。
   * 现在启动/连上/收尾时扫描一次，列出 name+size+已收字节，提供「继续 / 丢弃」。
   *
   * 诚实边界：接收端无法自己发起传输——「继续」的语义是**保留该半成品**，
   * 等对端重发同名同体积文件时由 `q_meta` 自动命中并续传；不是凭空续传。
   */
  async function refreshPartialsUi() {
    const items = await listPartials();
    const box = ensurePartialsBox();
    if (!box) return;
    box.textContent = '';
    if (!items.length) return;

    const head = document.createElement('div');
    head.className = 'lan-peer-queue-head';
    const title = document.createElement('span');
    title.className = 'lan-peer-queue-title';
    title.textContent = t('lan.partial.title');
    const count = document.createElement('span');
    count.className = 'lan-peer-queue-count';
    count.textContent = String(items.length);
    head.appendChild(title);
    head.appendChild(count);
    box.appendChild(head);

    const list = document.createElement('div');
    list.className = 'lan-peer-queue-list';
    box.appendChild(list);

    items.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'lan-peer-queue-item';

      const name = document.createElement('span');
      name.className = 'q-name';
      name.textContent = item.name;
      name.title = item.name;

      const meta = document.createElement('span');
      meta.className = 'q-meta';
      meta.textContent = `${formatBytes(item.bytes)} / ${formatBytes(item.size)}`;

      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'btn';
      keep.textContent = t('lan.partial.resume');
      keep.title = t('lan.partial.resumeTip');
      keep.addEventListener('click', () => {
        // 保留：不删盘，仅确认「等对端重发时继续用」。半成品已在清单里，无需额外登记。
        toast(t('lan.toast.partialKept'));
        log('INFO', t('lan.log.partialKept', { name: item.name, size: formatBytes(item.bytes) }));
      });

      const drop = document.createElement('button');
      drop.type = 'button';
      drop.className = 'btn danger';
      drop.textContent = t('lan.partial.discard');
      drop.title = t('lan.partial.discardTip');
      drop.addEventListener('click', async () => {
        partials.delete(item.fileId);
        await discardPartial(item.fileId);
        log('INFO', t('lan.log.partialDiscarded', { name: item.name }));
        toast(t('lan.toast.partialDiscarded'));
        await refreshPartialsUi();
      });

      row.appendChild(name);
      row.appendChild(meta);
      row.appendChild(keep);
      row.appendChild(drop);
      list.appendChild(row);
    });
  }

  function peerDisconnect(targetDeviceId = '') {
    if (targetDeviceId && peerChannels.has(targetDeviceId)) {
      const ch = peerChannels.get(targetDeviceId);
      peerChannels.delete(targetDeviceId);
      peerHub.removePeer(targetDeviceId);
      try { ch?.dc?.close(); } catch {}
      try { ch?.pc?.close(); } catch {}
      if (peerChannels.size > 0) {
        const nextCh = peerChannels.values().next().value;
        peerDc = nextCh?.dc || null;
        peerPc = nextCh?.pc || null;
        syncPeerUi();
        return;
      }
    }
    clearRoomPoll();
    stopPeerPing();
    cancelPeerPump();
    for (const ch of peerChannels.values()) {
      try { ch?.dc?.close(); } catch {}
      try { ch?.pc?.close(); } catch {}
    }
    peerChannels.clear();
    for (const p of peerHub.listPeers()) peerHub.removePeer(p.deviceId);
    try { peerDc?.close(); } catch {}
    try { peerPc?.close(); } catch {}
    peerDc = null;
    peerPc = null;
    peerManager.setConnState(PEER_CONN_STATES.DISCONNECTED);
    setPeer({ connected: false, code: '', codeKind: '', active: null, localDevice, peers: [] });
    log('INFO', t('lan.log.peerDisconnected'));
  }

  /**
   * 等对端的 `q_ready`（含续传起点）。
   *
   * 有界等待：老版本对端不回 q_ready，超时按 resumeFrom=0 继续（向后兼容），
   * 绝不因此悬挂。
   *
   * 返回 `{ resumeFrom, busy }`：`busy:true` 表示对端回了 q_busy，
   * 调用方**必须立即停止灌数据**（重排由 q_busy 分支完成），不能当 0 起点继续发。
   */
  function waitPeerReady(dc, taskId, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (resumeFrom, busy = false) => {
        if (settled) return;
        settled = true;
        dc.removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve({ resumeFrom: Math.max(0, Number(resumeFrom) || 0), busy: Boolean(busy) });
      };
      const onMsg = (event) => {
        if (typeof event.data !== 'string') return;
        let msg = null;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (String(msg.taskId || '') !== String(taskId)) return;
        if (msg.t === 'q_ready') finish(msg.resumeFrom);
        else if (msg.t === 'q_busy') finish(0, true);
        else if (msg.t === 'q_err') finish(0, true); // 对端判失败：同样不得继续发
      };
      const timer = setTimeout(() => finish(0), timeoutMs);
      dc.addEventListener('message', onMsg);
    });
  }

  async function pumpPeerQueue() {
    if (peerSending) return;
    const task = peerManager.nextSend();
    if (!task) return;
    peerSending = true;
    syncPeerUi();

    try {
      const file = task.file?.blob || task.file;
      if (!file) throw new Error(t('lan.err.invalidFile'));
      const dc = peerDc;
      if (!dc || dc.readyState !== 'open') throw new Error(t('lan.err.linkDown'));

      const total = Number(task.size) || 0;
      /* 摘要（2026-12-06 审计 A.1 第 67-72 行）：复用 legacy 的同一策略与同一 sha256Hex，
         不新造第二个哈希实现。超 DIGEST_MAX_BYTES 时**显式**发 `digest: ''`——
         字段缺失与「已声明但没算」必须能区分，接收端据此如实标「超限未校验」。 */
      let digest = '';
      if (total > 0 && total <= DIGEST_MAX_BYTES) {
        try { digest = await sha256Hex(new Uint8Array(await file.arrayBuffer())); } catch { digest = ''; }
      }

      /* **先注册 q_ready 监听再发 q_meta**：反过来的话，对端若回得极快，
         监听晚于帧到达就会漏掉，白白等满超时。
         监听期间到达的 q_busy / q_err 仍由 bindPeerChannel 的主 onmessage 处理（两者并行）。 */
      const readyPromise = waitPeerReady(dc, task.id, PEER_READY_TIMEOUT_MS);

      dc.send(JSON.stringify({
        t: 'q_meta',
        taskId: task.id,
        fileId: task.fileId,
        name: task.name,
        size: total,
        digest,
        /* 显式声明「本端支持续传协商」：对端据此才允许 resumeFrom>0。
           旧版对端不认这个字段，仍按 0 起点收 —— 语义向后兼容。 */
        resume: true,
      }));

      /* 等对端确认起点：只有接收端确认「同一 fileId 的半成品」才会给 >0。
         发送端不自行假设，避免「旧 100MB + 新整包」的翻倍写入。 */
      const ready = await readyPromise;

      /* 对端忙 / 对端判失败：**立刻停止**，一个数据字节都不许发。
         重排与失败登记已由主 onmessage 的 q_busy / q_err 分支完成；
         这里若照常往下走，就等于「无视 q_busy 继续灌数据」。 */
      if (ready.busy || task.status !== 'active') {
        dbg('pump aborted before send', { busy: ready.busy, status: task.status });
        return;
      }

      let offset = Math.max(0, Math.min(ready.resumeFrom, total));
      if (offset > 0) {
        task.offset = offset;
        task.detail = `${t('lan.phase.resuming')} · ${formatBytes(offset)} / ${formatBytes(total)}`;
        syncPeerUi();
      }
      const startTime = Date.now();
      const startOffset = offset;

      const READ_AHEAD_BYTES = 4 * 1024 * 1024;
      while (offset < total) {
        const batchEnd = Math.min(offset + READ_AHEAD_BYTES, total);
        const batchBuf = new Uint8Array(await file.slice(offset, batchEnd).arrayBuffer());
        let inner = 0;
        while (inner < batchBuf.byteLength) {
          const drainDeadline = Date.now() + HIGH_WATER_TIMEOUT_MS;
          while (dc.bufferedAmount > HIGH_WATER_MARK) {
            if (dc.readyState !== 'open') throw new Error(t('lan.err.linkDown'));
            if (cancelRequested) throw new Error(t('lan.err.cancelled'));
            if (Date.now() > drainDeadline) throw new Error(t('lan.err.sendStalled'));
            await onceEvent(dc, 'bufferedamountlow', 100);
          }
          if (dc.readyState !== 'open') throw new Error(t('lan.err.linkDown'));
          if (cancelRequested) throw new Error(t('lan.err.cancelled'));
          const subEnd = Math.min(inner + CHUNK_SIZE, batchBuf.byteLength);
          dc.send(batchBuf.subarray(inner, subEnd));
          const sentNow = subEnd - inner;
          inner = subEnd;
          offset += sentNow;
          task.sentBytes = offset;
          task.progress = progressPercent(offset, total);

          const now = Date.now();
          if (now - lastPeerUiAt >= UI_THROTTLE_MS || offset >= total) {
            const dt = (now - startTime) / 1000;
            const sentThisRun = offset - startOffset;
            const rate = dt > 0.3 ? sentThisRun / dt : 0;
            const eta = rate > 0 ? (total - offset) / rate : 0;
            task.detail = `${formatBytes(offset)} / ${formatBytes(total)} · ${formatRate(rate)} · ${t('lan.detail.remaining', { duration: t('lan.duration.sec', { n: Math.round(eta) }) })}`;
            syncPeerUi();
          }
        }
      }

      /* q_done 带上总字节与摘要：接收端以它作为**独立于 q_meta 的核对源**，
         这样「meta 被篡改/错配」也能被最终校验抓到（与 legacy 的 done 帧同构）。 */
      dc.send(JSON.stringify({ t: 'q_done', taskId: task.id, bytes: total, digest }));
      peerManager.finishSend(task.id, true);
      log('SUCCESS', t('lan.log.sendDone', { name: task.name }));
      toast(t('lan.toast.sendComplete', { name: task.name }));

      dc.send(JSON.stringify({ t: 'q_turn' }));
    } catch (err) {
      peerManager.finishSend(task.id, false, err.message);
      log('ERROR', t('lan.log.sendFailed', { msg: err.message }));
      toast(t('lan.toast.sendFailed', { msg: err.message }));
    } finally {
      peerSending = false;
      syncPeerUi();
      /* 2026-12-06（审计 A.1 第 88 行）：这里原来是 `setTimeout(pumpPeerQueue, 100)` 无条件轮询，
         空闲时也持续空转。现在主驱动改为事件（q_turn / q_ready / 入队显式 kick），
         只查一次「下一个任务还要等多久」：
           · null  ⇒ 没有可调度任务（队列空 / 发言权在对端 / 未连接），不排任何定时器；
           · 0     ⇒ 有已到点的任务（例如 q_busy 早退后队列里另一个包），排一次立即 kick；
           · >0    ⇒ 有任务处于退避期，排一次定向延迟，到点再试。
         每次 kick 都必然消费一个任务或使其状态变化，不会形成热循环。 */
      const delay = peerManager.nextSendDelay();
      if (delay !== null) schedulePeerPump(delay);
    }
  }

  /* 2026-11-19：getSendTargets 是 async（index.js:644，返回 Promise<File[]>）。
     旧实现同步取用后直接读 .length ⇒ Promise 无此属性 ⇒ 恒判「未勾选」直接返回，
     且入队时读 pkg.sizeBytes / pkg.blob，而目标是 File（只有 .size）⇒ 双重错配。
     现在 await 后直接以 File 为准，入队与 pumpPeerQueue 的 slice 语义一致。 */
  function enqueueToPeers(deviceIds, pkgIds) {
    const added = peerHub.enqueuePackages(deviceIds, pkgIds);
    syncPeerUi();
    return added;
  }

  async function peerSendAll() {
    const connected = peerHub.listPeers().filter((p) => p.status === 'connected');
    if (!connected.length) return;
    for (const p of connected) {
      await peerSend(p.deviceId);
    }
  }

  async function peerSend(targetDeviceId = '') {
    if (!directOrExplain()) return;
    if (targetDeviceId && peerChannels.has(targetDeviceId)) {
      peerDc = peerChannels.get(targetDeviceId).dc;
    }
    const queuedIds = targetDeviceId ? peerHub.drainQueue(targetDeviceId) : [];
    const targets = (queuedIds.length && typeof getSendTargetsByIds === 'function')
      ? await getSendTargetsByIds(queuedIds)
      : (getSendTargets ? await getSendTargets() : []);
    if (!targets.length) {
      toast(t('lan.toast.selectPacksToSend'));
      return;
    }
    targets.forEach((file) => {
      peerManager.enqueueSend({
        name: file.name || `${Date.now()}.zip`,
        size: Number(file.size) || 0,
        blob: file,
        /* 稳定身份（name+size+mtime）：断线重发/对端忙重排后仍是同一个包，
           接收端据此判断半成品可复用。不能用每次新生成的 taskId 代替。 */
        fileId: fileIdentity(file),
        lastModified: file.lastModified,
      });
    });
    syncPeerUi();
    toast(t('lan.toast.tasksQueued', { n: targets.length }));
    void pumpPeerQueue();
  }

  const onPageHide = () => {
    /* 页面卸载是**唯一**允许全局收尾的时刻（#36 P1-2）：
       两条通道的 sink 都要关，不能像旧实现那样只关 legacy 那一份。 */
    closeAllSessions();
    peerDisconnect();
  };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  /**
   * 模式切换（#36 P1-2 旁证）：旧实现 `setMode: (m) => { lanMode = m; }` 只赋值、
   * 全仓零读取 ⇒ 是死控件。现在它是一个**真门禁**：
   * - 切到 `legacy`：显式收尾 peer 通道的**接收会话**，避免用户以为「已经切走了」
   *   而 peer 仍在后台往同一个攒批器写盘（两条链共用攒批器时尤其容易错位）；
   * - 切到 `peer`：同理收尾 legacy 的接收会话。
   * 发送侧与连接级资源不在此处强杀（用户可能只想切视图），接收侧不跨模式污染即可。
   * @param {'legacy'|'peer'} mode
   */
  function setMode(mode) {
    const next = mode === 'legacy' ? 'legacy' : 'peer';
    if (next === lanMode) return;
    lanMode = next;
    /* 关闭动作**延后一拍**：closeSession 内部会用到 peer 侧的清理函数,
       而 setMode 可能在「对等运行时区块」初始化之前被 view 调用到（模块加载即绑定）。
       用 queueMicrotask 延后，既不改语义（仍是立刻收尾），也彻底避开 TDZ。 */
    const stale = next === 'legacy' ? PEER_SESSION_KEY : LEGACY_SESSION_KEY;
    queueMicrotask(() => { try { closeSession(stale); } catch { /* 会话未建立 */ } });
    dbg('lan mode switched', next);
  }

  /** 卸载：摘掉页面监听并做一次全局收尾（两条通道都关）。 */
  function destroy() {
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    cancelPeerPump();
    closeAllSessions();
    peerDisconnect();
  }

  // 打开面板即扫描一次可复用半成品（不依赖连接成功：断链遗留的 .part 也要能被发现）。
  void refreshPartialsUi();

  return {
    generate, applyAnswer, acceptOffer, retry, cancel, abandon, destroy,
    peerGenerate, peerConnect, peerDisconnect, peerSend, peerSendAll, enqueueToPeers, setMode,
    getLocalDevice: () => ({ ...localDevice }),
    listPeers: () => peerHub.listPeers(),
    getNetworkConfig: () => readRtcNetworkConfig(),
    saveNetworkConfig: (patch) => saveRtcNetworkConfig(patch),
  };
}
