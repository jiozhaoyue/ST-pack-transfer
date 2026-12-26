/**
 * 局域网互传 · 纯逻辑核心（无 DOM / 无网络 / 无 WebRTC）
 *
 * 分层（L1-MR-6）：本文件必须能在 Node/Vitest 直接跑，故不碰 `window` / `RTCPeerConnection` /
 * `document`。浏览器侧装配在 `src/ui/lan-transfer-panel.js`。
 *
 * 参考实现取长补短（2026-10-14 取证）：
 *   · Luker（`src/sync/*`）——一次性配对链接、按条目核对、连不上/认证失败分别报错；
 *   · TauriTavern（`tt-adapter-sync/src/sync/lan/*`）——阶段+进度事件、能力协商、原子落盘、自然续传。
 * **不照搬的**：两者都是「本机起 HTTP 服务、对端连过来」。本插件纯前端，浏览器**不能监听端口**，
 * 故核心换成 WebRTC DataChannel（已实测：无 STUN 时 mDNS 候选可用、DataChannel 可开、32KB 消息可达）。
 *
 * 会话模型＝**一次性取件码**（用户裁定）：传输完成或超时即失效，不留配对记录。
 */

/** 取件码版本前缀。换编码格式时改这个值，旧码自然失效。 */
export const PICKUP_PREFIX = 'SZC1';

/** 取件码默认有效期（毫秒）。 */
export const PICKUP_TTL_MS = 10 * 60 * 1000;

/** 信令负载版本。v1 是只有 `{role, sdp}` 的旧码，仍可解析。 */
export const SIGNAL_VERSION = 2;

/** 摘要核对的体积上限：超过它只用字节数核对（SHA-256 需要整块缓冲）。 */
export const DIGEST_MAX_BYTES = 512 * 1024 * 1024;

/** DataChannel 单条消息块大小（2026-11-21 吞吐调优）：原 64KB 仅为兼容保守值，实测成为瓶颈。
 *  256KB 在现代 Chrome/Firefox 的 SCTP maxMessageSize（≥256KB）内，减少 JS 层 send/await 次数 4 倍。 */
export const CHUNK_SIZE = 256 * 1024;

/** 传输阶段（与 TT 的 phase 语义对齐：阶段 + 进度）。 */
export const TRANSFER_PHASES = Object.freeze({
  IDLE: 'idle',
  WAITING: 'waiting',
  CONNECTING: 'connecting',
  TRANSFERRING: 'transferring',
  DONE: 'done',
  FAILED: 'failed',
});

// ─────────────────────────────────────────────────────────────────────────────
// 取件码编解码
// ─────────────────────────────────────────────────────────────────────────────

/** base64url 编码（无填充）。浏览器与 Node 共用，避免依赖 Buffer。 */
export function toBase64Url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let b64 = '';
  if (typeof btoa === 'function') {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < arr.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, arr.subarray(i, i + CHUNK)));
    }
    b64 = btoa(parts.join(''));
  } else if (typeof Buffer !== 'undefined') {
    b64 = Buffer.from(arr).toString('base64');
  }
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url 解码 → Uint8Array。 */
export function fromBase64Url(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(padded, 'base64'));
  throw new Error('无 base64 解码能力');
}

const SHARED_TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const SHARED_TEXT_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

const utf8Encode = (s) => (SHARED_TEXT_ENCODER
  ? SHARED_TEXT_ENCODER.encode(s)
  : new Uint8Array(Buffer.from(s, 'utf8')));

const utf8Decode = (b) => (SHARED_TEXT_DECODER
  ? SHARED_TEXT_DECODER.decode(b)
  : Buffer.from(b).toString('utf8'));

/**
 * deflate 压缩（可用时）。`CompressionStream` 在浏览器与 Node 18+ 都存在，
 * 但**不作为硬依赖**——缺失时返回 null，调用方走未压缩路径。
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array|null>}
 */
async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(cs);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

/** deflate 解压（可用时）。 */
async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

/**
 * 把信令负载编成一次性取件码。
 *
 * 格式：`<PREFIX>.<flags>.<payload>`
 *   flags = `z`（已 deflate）或 `n`（原样）
 * SDP 含大量重复行，deflate 后通常压到三成左右；压缩不可用时原样携带，功能不缺。
 *
 * @param {object} payload 信令负载（如 `{ role, sdp, name }`）
 * @returns {Promise<string>}
 */
export async function encodePickupCode(payload) {
  const json = JSON.stringify(payload ?? {});
  const raw = utf8Encode(json);
  const packed = await deflateRaw(raw);
  if (packed) return `${PICKUP_PREFIX}.z.${toBase64Url(packed)}`;
  return `${PICKUP_PREFIX}.n.${toBase64Url(raw)}`;
}

/**
 * 解析取件码。**任何形态错误都抛**——静默返回空对象会让用户拿着坏码一路走到超时。
 *
 * @param {string} code
 * @returns {Promise<object>}
 */
export async function decodePickupCode(code) {
  const text = String(code ?? '').trim();
  if (!text) throw new Error('取件码为空');
  const parts = text.split('.');
  if (parts.length !== 3 || parts[0] !== PICKUP_PREFIX) {
    throw new Error('取件码格式不对');
  }
  const [, flags, body] = parts;
  const bytes = fromBase64Url(body);
  if (flags === 'n') return JSON.parse(utf8Decode(bytes));
  if (flags !== 'z') throw new Error(`取件码标志位不认识：${flags}`);
  const inflated = await inflateRaw(bytes);
  if (!inflated) throw new Error('本环境不支持解压取件码');
  return JSON.parse(utf8Decode(inflated));
}

// ─────────────────────────────────────────────────────────────────────────────
// 信令负载（v2：带文件身份与续传偏移）
// ─────────────────────────────────────────────────────────────────────────────

/** FNV-1a 32 位：短、稳定、无依赖，仅用于「同一个包」的身份判定。 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 文件身份：`name:size:lastModified` 的短哈希。
 * 只用于续传判定——**不作为安全凭据**，也不假定跨设备完全相同。
 *
 * @param {{name?: string, size?: number, lastModified?: number}} file
 * @returns {string}
 */
export function fileIdentity(file = {}) {
  const name = String(file.name ?? '');
  const size = Number(file.size) || 0;
  const mtime = Number(file.lastModified) || 0;
  return `f${fnv1a(`${name}:${size}:${mtime}`).toString(36)}`;
}

export const SIGNAL_ROLE_PEER_OFFER = 'peer_offer';
export const SIGNAL_ROLE_PEER_ANSWER = 'peer_answer';

/**
 * 组装信令负载（支持传统单次模式与长连接对等模式）。
 *
 * @param {{role: 'offer'|'answer'|'peer_offer'|'peer_answer', sdp: string, file?: object, fileId?: string, resumeFrom?: number, peerId?: string}} input
 * @returns {object}
 */
export function buildSignalPayload(input = {}) {
  const isPeer = input.role === SIGNAL_ROLE_PEER_OFFER || input.role === SIGNAL_ROLE_PEER_ANSWER;
  const payload = {
    v: SIGNAL_VERSION,
    role: input.role,
    sdp: String(input.sdp ?? ''),
  };
  if (isPeer) {
    payload.peer = true;
    payload.peerId = String(input.peerId || `p_${Math.random().toString(36).slice(2, 8)}`);
    payload.caps = { queue: true, batch: true, credit: true };
    return payload;
  }
  if (input.file) {
    payload.file = { id: input.fileId || fileIdentity(input.file), name: input.file.name, size: input.file.size };
  } else if (input.fileId) {
    payload.file = { id: input.fileId };
  }
  if (Number(input.resumeFrom) > 0) payload.resumeFrom = Number(input.resumeFrom);
  return payload;
}

/**
 * 组装对等长连接握手信令。
 */
export function buildPeerSignalPayload(input = {}) {
  return buildSignalPayload({
    ...input,
    role: input.role === 'answer' || input.role === SIGNAL_ROLE_PEER_ANSWER
      ? SIGNAL_ROLE_PEER_ANSWER
      : SIGNAL_ROLE_PEER_OFFER,
  });
}

/**
 * 解析信令负载并归一化。
 *
 * @param {object} raw
 * @returns {{version: number, role: string, sdp: string, file: object|null, fileId: string, resumeFrom: number, isPeer: boolean, peerId: string}}
 */
export function readSignalPayload(raw = {}) {
  const role = raw.role;
  const isPeer = role === SIGNAL_ROLE_PEER_OFFER || role === SIGNAL_ROLE_PEER_ANSWER || Boolean(raw.peer);
  if (role !== 'offer' && role !== 'answer' && !isPeer) throw new Error('不是局域网互传的码');
  if (!raw.sdp || typeof raw.sdp !== 'string') throw new Error('码里没有连接信息');
  const file = raw.file && typeof raw.file === 'object' ? raw.file : null;
  return {
    version: Number(raw.v) || 1,
    role: isPeer
      ? (role === SIGNAL_ROLE_PEER_ANSWER || role === 'answer' ? SIGNAL_ROLE_PEER_ANSWER : SIGNAL_ROLE_PEER_OFFER)
      : role,
    sdp: raw.sdp,
    file,
    fileId: file?.id ? String(file.id) : '',
    resumeFrom: Math.max(0, Number(raw.resumeFrom) || 0),
    isPeer,
    peerId: isPeer ? String(raw.peerId || '') : '',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 人读格式
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 体积 / 速率 / 耗时格式化：**实现唯一真源在 `format-model.js`**，此处重导出
 * 以保持既有调用方（UI 面板、单测）零改动。
 */
export { formatBytes, formatRate, formatDuration } from './format-model.js';

// ─────────────────────────────────────────────────────────────────────────────
// 分块与进度
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把总字节数切成块数。总长为 0 时返回 0（空包不该产生一个空块）。
 * @param {number} totalBytes
 * @param {number} [chunkSize]
 */
export function chunkCount(totalBytes, chunkSize = CHUNK_SIZE) {
  const total = Number(totalBytes) || 0;
  if (total <= 0) return 0;
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) throw new Error('块大小非法');
  return Math.ceil(total / chunkSize);
}

/**
 * 计算下一个要发的块区间。纯函数，便于断点续传复用。
 * @param {number} index 0 基块下标
 * @param {number} totalBytes
 * @param {number} [chunkSize]
 * @returns {{start: number, end: number} | null} end 为**开区间**；越界返回 null
 */
export function chunkRange(index, totalBytes, chunkSize = CHUNK_SIZE) {
  const total = Number(totalBytes) || 0;
  const start = index * chunkSize;
  if (index < 0 || start >= total) return null;
  return { start, end: Math.min(start + chunkSize, total) };
}

/**
 * 进度读数（0–100，一位小数）。总长为 0 时按 100 处理——空包直接算完成。
 * @param {number} sentBytes
 * @param {number} totalBytes
 */
export function progressPercent(sentBytes, totalBytes) {
  const total = Number(totalBytes) || 0;
  if (total <= 0) return 100;
  const sent = Math.min(Math.max(Number(sentBytes) || 0, 0), total);
  return Math.round((sent / total) * 1000) / 10;
}

// ─────────────────────────────────────────────────────────────────────────────
// 传输状态机（纯）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 一次性传输的状态机。
 *
 * **一次性**（用户裁定）：完成或失败即终态；取件码在终态后失效，不提供「重新连接」——
 * 重传要走一次全新的取件码，避免留下长期可用的配对通道。
 *
 * @param {{now?: () => number}} [opts]
 */
export function createTransferMachine({ now = () => Date.now() } = {}) {
  let phase = TRANSFER_PHASES.IDLE;
  let totalBytes = 0;
  let sentBytes = 0;
  let receivedBytes = 0;
  let error = '';
  let expiresAt = 0;

  const guard = (allowed) => {
    if (!allowed.includes(phase)) {
      throw new Error(`状态 ${phase} 不允许该操作`);
    }
  };

  return {
    getState: () => ({ phase, totalBytes, sentBytes, receivedBytes, error, expiresAt }),

    /** 生成取件码后进入等待接入。 */
    openPickup({ total = 0, ttlMs = PICKUP_TTL_MS } = {}) {
      guard([TRANSFER_PHASES.IDLE]);
      phase = TRANSFER_PHASES.WAITING;
      totalBytes = Number(total) || 0;
      expiresAt = now() + ttlMs;
      return this.getState();
    },

    /** 对端已接入，开始握手。 */
    connecting() {
      guard([TRANSFER_PHASES.WAITING, TRANSFER_PHASES.IDLE]);
      phase = TRANSFER_PHASES.CONNECTING;
      return this.getState();
    },

    /** 通道打开，进入传输。 */
    start() {
      guard([TRANSFER_PHASES.CONNECTING]);
      phase = TRANSFER_PHASES.TRANSFERRING;
      return this.getState();
    },

    /** 发送端上报已发出字节数。 */
    advanceSent(bytes) {
      guard([TRANSFER_PHASES.TRANSFERRING]);
      sentBytes = Math.min(sentBytes + (Number(bytes) || 0), totalBytes);
      return this.getState();
    },

    /** 接收端上报已收字节数。 */
    advanceReceived(bytes) {
      guard([TRANSFER_PHASES.TRANSFERRING]);
      receivedBytes = Math.min(receivedBytes + (Number(bytes) || 0), totalBytes);
      return this.getState();
    },

    finish() {
      guard([TRANSFER_PHASES.TRANSFERRING]);
      phase = TRANSFER_PHASES.DONE;
      return this.getState();
    },

    fail(message) {
      if (phase === TRANSFER_PHASES.DONE) return this.getState();
      phase = TRANSFER_PHASES.FAILED;
      error = String(message ?? '');
      return this.getState();
    },

    /** 取件码是否已过期（等待/连接阶段才有意义）。 */
    isExpired() {
      if (!expiresAt) return false;
      return now() > expiresAt;
    },

    /** 取件码是否仍然可用：只在等待接入阶段且未过期。 */
    isPickupValid() {
      return phase === TRANSFER_PHASES.WAITING && !this.isExpired();
    },

    percent: () => (phase === TRANSFER_PHASES.TRANSFERRING || phase === TRANSFER_PHASES.DONE
      ? progressPercent(sentBytes || receivedBytes, totalBytes)
      : 0),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 传输核对（借鉴 Luker 的「按条目数核对」）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 核对接收端与源端是否一致。
 *
 * 判据优先级：**摘要 > 条目数 + 字节数**。
 * 只有两端都带 `digest` 时才做摘要比对；缺任一端就退回字节数核对，
 * 并在 `digestChecked:false` 里如实标出——**不谎称做了摘要**。
 *
 * @param {{files?: number, bytes?: number, digest?: string}} source
 * @param {{files?: number, bytes?: number, digest?: string}} received
 * @returns {{ok: boolean, reason: string, digestChecked: boolean}}
 */
export function verifyTransfer(source = {}, received = {}) {
  const sf = Number(source.files) || 0;
  const rf = Number(received.files) || 0;
  if (sf !== rf) return { ok: false, reason: `条目数不一致 ${sf} ≠ ${rf}`, digestChecked: false };
  const sb = Number(source.bytes) || 0;
  const rb = Number(received.bytes) || 0;
  if (sb !== rb) return { ok: false, reason: `字节数不一致 ${sb} ≠ ${rb}`, digestChecked: false };
  const sd = typeof source.digest === 'string' ? source.digest : '';
  const rd = typeof received.digest === 'string' ? received.digest : '';
  if (sd && rd) {
    if (sd !== rd) return { ok: false, reason: '内容摘要不一致', digestChecked: true };
    return { ok: true, reason: '', digestChecked: true };
  }
  return { ok: true, reason: '', digestChecked: false };
}

/**
 * 采集直连所需的环境事实（纯逻辑 + 防御性读取，便于测试注入与日志诊断）。
 *
 * `hasRtc` 不只看 `typeof RTCPeerConnection`：还实际构造一次空 PC，区分
 * 「全局不存在」与「构造被策略/扩展拒绝」。`rtcError` 记录失败原因供日志排查。
 */
export function probeDirectEnvironment(env = {}) {
  const secure = env.isSecureContext !== undefined
    ? Boolean(env.isSecureContext)
    : (typeof window !== 'undefined' && Boolean(window.isSecureContext));
  let hasRtc = false;
  let rtcError = '';
  if (env.hasRTC !== undefined) {
    hasRtc = Boolean(env.hasRTC);
    rtcError = hasRtc ? '' : String(env.rtcError || 'injected');
  } else if (typeof RTCPeerConnection !== 'function') {
    hasRtc = false;
    rtcError = 'undefined';
  } else {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      try { pc.close(); } catch { /* 关闭失败不影响可用性判定 */ }
      hasRtc = true;
    } catch (err) {
      hasRtc = false;
      rtcError = String(err?.name || err?.message || err || 'construct-failed');
    }
  }
  let origin = '';
  try {
    if (env.origin !== undefined) origin = String(env.origin);
    else if (typeof location !== 'undefined') origin = String(location.origin || '');
  } catch { origin = ''; }
  let userAgent = '';
  try {
    if (env.userAgent !== undefined) userAgent = String(env.userAgent);
    else if (typeof navigator !== 'undefined') userAgent = String(navigator.userAgent || '');
  } catch { userAgent = ''; }
  return { secure, hasRtc, rtcError, origin, userAgent };
}

/**
 * 当前环境能否直连，以及**连不上时怎么办**。
 *
 * WebRTC 要求**安全上下文**：`https` 或 `localhost` 可用；
 * 用 `http://<局域网IP>` 访问酒馆时**不是**安全上下文，`RTCPeerConnection` 会被拒。
 * 这条不是猜测——浏览器规范如此，且必须**如实告诉用户**，不能假装能连。
 *
 * 判定顺序：**先判安全上下文，再判 WebRTC**。Chromium 对非安全上下文按
 * `[SecureContext]` 隐藏 `RTCPeerConnection`（`typeof` 直接是 undefined），
 * 若先判 RTC 会把「非安全上下文」误报成「本浏览器不支持直连」，盖掉真正的
 * 原因与出路（2026-12-18 用户 8443 排障实测）。
 *
 * ⚠️ 2026-12-08 实机截图反馈（主人明令）：旧实现只返回「当前地址不是安全上下文」
 * 这类**纯状态**，用户看完仍然不知道该做什么。现在每条不可用结论都必须带：
 * 1. `code`：稳定标识（供 UI 绑定 `?` 帮助 / 文档站 / 看日志三联引导）；
 * 2. `route`：不可用原因的类别（`insecure-context` / `no-rtc`）；
 * 3. `actions`：**可直接执行**的出路清单，`{ id, kind, target? }`——
 *    `kind: 'how-to'` 表示按说明操作，`kind: 'switch'` 表示改走 active 指定的通道；
 * 4. `detail`：给用户的一行「怎么办」，短句、无括号、无分号（G-16）。
 *
 * @param {object} [env] 便于测试注入
 * @param {boolean} [env.isSecureContext]
 * @param {boolean} [env.hasRTC]
 * @param {string} [env.url] 当前页面地址（用于提示具体该换成什么）
 * @returns {{direct: boolean, reason: string, code: string, route: string,
 *   actions: Array<{id: string, kind: string, target?: string}>, detail: string}}
 */
export function probeDirectCapability(env = {}) {
  const info = probeDirectEnvironment(env);

  if (!info.secure) {
    return {
      direct: false,
      reason: '当前地址不是安全上下文',
      code: 'LAN_INSECURE_CONTEXT',
      route: 'insecure-context',
      actions: [
        { id: 'use-localhost', kind: 'how-to', target: 'localhost' },
        { id: 'use-https', kind: 'how-to', target: 'https' },
        { id: 'allow-origin', kind: 'how-to', target: 'browser-origin' },
        { id: 'switch-cloud', kind: 'switch', target: 'cloud' },
        { id: 'switch-qr', kind: 'switch', target: 'qr' },
      ],
      detail: '改用 localhost 或 HTTPS 打开，或放行此地址，或改走云端仓库与相册扫码',
    };
  }
  if (!info.hasRtc) {
    return {
      direct: false,
      reason: '本浏览器不支持直连',
      code: 'LAN_NO_RTC',
      route: 'no-rtc',
      actions: [
        { id: 'use-webrtc-browser', kind: 'how-to', target: 'webrtc-browser' },
        { id: 'switch-cloud', kind: 'switch', target: 'cloud' },
        { id: 'switch-qr', kind: 'switch', target: 'qr' },
      ],
      detail: '当前内核或浏览器扩展禁用了 WebRTC（请检查如 WebRTC Control 等拦截 WebRTC 的扩展，或改用 Chrome / Edge / Firefox 打开），也可改走云端仓库与相册扫码传输',
    };
  }
  return {
    direct: true,
    reason: '',
    code: '',
    route: '',
    actions: [],
    detail: '',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// P0 对等长连接与双向任务队列状态机（无身份、保持连接不重连、交替调度）
// ─────────────────────────────────────────────────────────────────────────────

export const PEER_CONN_STATES = Object.freeze({
  DISCONNECTED: 'disconnected',
  PAIRING: 'pairing',
  CONNECTED: 'connected',
  FAILED: 'failed',
});

/**
 * 局域网对等长连接队列管理器（纯逻辑核心，Node 可测）。
 */
export function createPeerQueueManager({ now = () => Date.now() } = {}) {
  let connState = PEER_CONN_STATES.DISCONNECTED;
  let rtt = 0;
  const sendQueue = [];
  const recvQueue = [];
  let currentSending = null;
  let currentReceiving = null;
  let turn = 'self'; // 'self' | 'peer' (交替轮换令牌，避免双方抢发信道冲突)

  return {
    getState: () => ({
      connState,
      rtt,
      turn,
      sendQueue: [...sendQueue],
      recvQueue: [...recvQueue],
      currentSending: currentSending ? { ...currentSending } : null,
      currentReceiving: currentReceiving ? { ...currentReceiving } : null,
    }),

    setConnState(s) {
      connState = s;
      if (s === PEER_CONN_STATES.DISCONNECTED || s === PEER_CONN_STATES.FAILED) {
        currentSending = null;
        currentReceiving = null;
        // 断链时把在途发送任务退回队列：nextSend 只认 queued，
        // 否则 currentSending 被清空后任务永久停在 active，重连后再也调度不到。
        for (const task of sendQueue) {
          if (task.status === 'active') task.status = 'queued';
        }
      }
      return this.getState();
    },

    setRtt(ms) {
      rtt = Math.max(0, Math.round(Number(ms) || 0));
      return rtt;
    },

    /**
     * 入队一个发送任务。
     *
     * `fileId` 是**稳定身份**（由调用方传入，或按 name+size+mtime 派生）：
     * 断线重连/对端忙重排后仍是同一个包，接收端才能据此判断「这是同一份半成品」，
     * 从而安全复用 `resumeFrom`。`id` 仍按时间+随机生成（每次尝试不同）。
     *
     * @param {object} file `{ name, size, blob, fileId?, lastModified?, resumeFrom? }`
     * @returns {object} 任务记录
     */
    enqueueSend(file) {
      const task = {
        id: `task_${now()}_${Math.random().toString(36).slice(2, 7)}`,
        fileId: String(file?.fileId || fileIdentity({
          name: file?.name,
          size: file?.size,
          lastModified: file?.lastModified,
        })),
        file,
        name: file?.name || 'unnamed.zip',
        size: Number(file?.size) || 0,
        status: 'queued', // queued | active | done | failed
        progress: 0,
        sentBytes: 0,
        // 续传起点：仅在对端确认「同一 fileId 的半成品」后才可能 >0。
        offset: Math.max(0, Number(file?.resumeFrom) || 0),
        // 重排退避：notBefore 之前 nextSend 不取它，避免 q_busy 后立刻重撞。
        notBefore: 0,
        attempts: 0,
        createdAt: now(),
      };
      sendQueue.push(task);
      return task;
    },

    removeSend(id) {
      const idx = sendQueue.findIndex((t) => t.id === id);
      if (idx >= 0 && sendQueue[idx].status !== 'active') {
        const [removed] = sendQueue.splice(idx, 1);
        return removed;
      }
      return null;
    },

    /**
     * 把某个任务标记为失败（可在任务仍是 currentSending、或已被 finishSend 收尾之后调用）。
     *
     * 存在理由（2026-12-06 审计 A.1）：对端的 `q_err` 可能在发送端已把任务标成功后
     * 才到达（校验是接收端 finalize 后才做的）。此时仍必须把**失败事实**落到任务上，
     * 而不是静默吞掉——否则 UI 显示「已完成」，实际对端判了内容损坏。
     *
     * @param {string} id
     * @param {string} [errorMsg]
     * @returns {object|null} 被标记的任务（找不到返回 null）
     */
    failSend(id, errorMsg = '') {
      const task = sendQueue.find((t) => t.id === id);
      if (!task) return null;
      task.status = 'failed';
      if (errorMsg) task.error = String(errorMsg);
      if (currentSending && currentSending.id === id) {
        currentSending = null;
        turn = 'peer';
      }
      return task;
    },

    /**
     * 队列补漏查询（只读）：返回「下次值得再调度」的延迟毫秒；无需补漏时 null。
     *
     * 存在理由（2026-12-06 审计 A.1 第 88 行）：`pumpPeerQueue` 原先在 `finally` 里
     * 每 100ms 无条件空转，空闲时也持续 tick。改为事件驱动（q_turn / q_ready / 入队显式 kick）
     * 之后，只剩一种情况需要定时补漏：**有 queued 任务，但因 notBefore 退避还没到点**
     * （被对端 q_busy 重排）。此时给一次定向延迟，不轮询。
     *
     * @returns {number|null}
     */
    nextSendDelay() {
      if (connState !== PEER_CONN_STATES.CONNECTED) return null;
      // 正在发送 / 发言权在对端：由本任务收尾或 q_turn 驱动，不要外部补漏。
      if (currentSending) return null;
      if (turn !== 'self') return null;
      const at = now();
      let earliest = Infinity;
      for (const t of sendQueue) {
        if (t.status !== 'queued') continue;
        const notBefore = Number(t.notBefore) || 0;
        if (notBefore <= at) return 0;
        if (notBefore < earliest) earliest = notBefore;
      }
      return earliest === Infinity ? null : Math.max(0, earliest - at);
    },

    /** 调度下一个发送任务：需连接就绪、持有发言令牌、且无正在发送任务。 */
    nextSend() {
      if (connState !== PEER_CONN_STATES.CONNECTED) return null;
      // 交替调度：令牌在对端时本端不得抢发，否则双方同时占信道冲突。
      if (turn !== 'self') return null;
      if (currentSending) return null;
      const at = now();
      // 被对端拒绝（q_busy）而重排的任务带 notBefore，到点前跳过——不空转重撞。
      const next = sendQueue.find((t) => t.status === 'queued' && (Number(t.notBefore) || 0) <= at);
      if (!next) return null;
      next.status = 'active';
      next.attempts = (Number(next.attempts) || 0) + 1;
      currentSending = next;
      return next;
    },

    /**
     * 把在途发送任务退回队列（对端忙重排）。
     *
     * 与 `finishSend` 的区别：**不** 把任务标成 done/failed，**不** 交出发言令牌——
     * 只是让出这一次机会，稍后由 `nextSend` 重新调度。`offset` 保持已发偏移语义，
     * 由调用方在收到 `q_ready.resumeFrom` 后决定实际起点（不允许自行假设）。
     *
     * @param {string} id 任务 id
     * @param {number} [delayMs] 退避毫秒（默认 1500）
     * @returns {object|null} 被重排的任务
     */
    requeueSend(id, delayMs = 1500) {
      if (!currentSending || currentSending.id !== id) return null;
      const task = currentSending;
      task.status = 'queued';
      task.notBefore = now() + Math.max(0, Number(delayMs) || 0);
      currentSending = null;
      return task;
    },

    finishSend(id, ok = true, errorMsg = '') {
      if (currentSending && currentSending.id === id) {
        currentSending.status = ok ? 'done' : 'failed';
        if (errorMsg) currentSending.error = errorMsg;
        const finished = currentSending;
        currentSending = null;
        // 交出发送令牌，允许对端发起传输（交替调度）
        turn = 'peer';
        return finished;
      }
      return null;
    },

    /**
     * 登记对端开始传输任务。
     *
     * ⚠️ **重入保护（2026-12-06）**：此前直接覆盖 `currentReceiving`，
     * 对端发来第二条 `q_meta`（重连、重试、或恶意对端）时，前一条在途接收被**静默丢弃**：
     * 它已写入的字节仍留在 sink 里、`advanceReceive` 却记到新任务上 ⇒ 进度与落盘数据错位，
     * 且旧任务永远停在 active（UI 上是一条永不结束的接收）。
     * 现在：同 taskId 重入 ⇒ 返回原任务（幂等，对端重发元数据不破坏进行中的接收）；
     * 不同 taskId 而当前仍有 active 接收 ⇒ 拒绝并返回 `{ok:false, reason:'busy'}` 形状的标记，
     * 由调用方告知对端「稍后重试」，绝不抢占。
     * @param {object} meta `{ taskId, name, size, digest }`
     * @returns {object} 任务记录（被拒时带 `rejected:true`）
     */
    startReceive(meta) {
      const id = String(meta?.taskId || `r_${now()}`);
      if (currentReceiving) {
        if (currentReceiving.id === id) return currentReceiving;
        // 拒绝抢占：把拒绝事实写进返回值，调用方必须回报给对端，不得静默。
        // 保留 `name` / `size` 字段形状：既有调用方会直接渲染它们，缺字段会显示 undefined。
        return {
          id,
          name: String(meta?.name || 'incoming.zip'),
          size: Number(meta?.size) || 0,
          rejected: true,
          reason: 'busy',
          activeTaskId: currentReceiving.id,
        };
      }
      const task = {
        id,
        name: String(meta?.name || 'incoming.zip'),
        size: Number(meta?.size) || 0,
        digest: String(meta?.digest || ''),
        status: 'active',
        receivedBytes: 0,
        progress: 0,
        createdAt: now(),
      };
      currentReceiving = task;
      recvQueue.unshift(task);
      return task;
    },

    advanceReceive(bytes) {
      if (!currentReceiving) return null;
      currentReceiving.receivedBytes = Math.min(
        currentReceiving.receivedBytes + (Number(bytes) || 0),
        currentReceiving.size || Infinity,
      );
      if (currentReceiving.size > 0) {
        currentReceiving.progress = progressPercent(currentReceiving.receivedBytes, currentReceiving.size);
      }
      return currentReceiving;
    },

    finishReceive(ok = true, errorMsg = '') {
      if (!currentReceiving) return null;
      currentReceiving.status = ok ? 'done' : 'failed';
      if (errorMsg) currentReceiving.error = errorMsg;
      const finished = currentReceiving;
      currentReceiving = null;
      // 接收完成后收回发送令牌，自己可以继续发
      turn = 'self';
      return finished;
    },

    yieldTurn() {
      turn = 'peer';
    },

    takeTurn() {
      turn = 'self';
    },
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * 接收侧「控制帧 vs 数据帧」顺序保证（2026-12-08 修复 q_done 早于末帧的竞态）
 *
 * 真实缺陷（HANDOFF §2.3 第 3 项 / `lan-author` #45）：
 * 发送端发出最后一帧二进制数据后立刻发 `q_done`；接收端两条消息在同一个 DataChannel
 * 上**顺序到达**，但处理却是**两套异步链**：
 *   · 数据帧 → `recvBatcher.push()` → 攒批计时器/阈值 → `writeChain`
 *   · `q_done` → `flush()` + `await writeChain`
 * 一旦 `writeChain` 在 `q_done` 到达时还没把**最后一帧**排进去（例如该帧刚 push 完、
 * 批次仍挂在 pending 里而 flush 的时序与 push 交错），finalize 就会读到残缺内容 ⇒
 * 摘要校验必然失败 ⇒ 报 digest-mismatch 并删掉本来完好的半成品。
 *
 * 修法：接收端**只有一个权威的「已收字节」与「已入链尾部」**，控制帧必须先与数据帧
 * 对齐再判定完成。本模块把这套顺序保证抽成纯逻辑，便于在 Node/Vitest 直接验证：
 *   · `expectBytes`：`q_done` 声明的总字节；到达时若 `receivedBytes < expectBytes`，
 *     判定为「数据尚未到齐」，**不得 finalize**，转入有界等待；
 *   · `drain`：等待在途批写链清空并返回最终字节数；
 *   · `settle`：只有 `receivedBytes === expectBytes` 才允许收尾，否则返回 `incomplete`。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 接收完成判定的结果枚举（供 UI 映射文案，禁止用裸字符串散落各处）。 */
export const RECV_SETTLE = Object.freeze({
  /** 字节数与声明一致，可以 finalize + 校验。 */
  COMPLETE: 'complete',
  /** 声明字节还没到齐（末帧仍在途）：必须等待，不得 finalize。 */
  INCOMPLETE: 'incomplete',
  /** 实际字节多于声明：包体异常（对端重复发送 / 身份错配），必须拒绝。 */
  OVERFLOW: 'overflow',
});

/**
 * 创建一个接收顺序守卫。
 *
 * 用法（接线层）：
 * ```js
 * const guard = createReceiveGuard({ taskId });
 * guard.onChunk(byteLength);                       // 每个数据帧
 * const verdict = guard.onDone({ bytes, digest }); // q_done 到达
 * if (verdict.state === RECV_SETTLE.INCOMPLETE) { …等待/超时… } else { finalize }
 * ```
 *
 * @param {{taskId?: string}} [options]
 */
export function createReceiveGuard({ taskId = '' } = {}) {
  let receivedBytes = 0;
  let expectedBytes = null;
  let doneSeen = false;
  let settled = false;
  let overflowed = false;
  let lastDigest = '';

  const snapshot = () => ({
    taskId: String(taskId || ''),
    receivedBytes,
    expectedBytes,
    doneSeen,
    settled,
    overflowed,
    digest: lastDigest,
    /** 还差多少字节（未声明总量时为 null，不编造 0）。 */
    missingBytes: expectedBytes === null ? null : Math.max(0, expectedBytes - receivedBytes),
  });

  return {
    /** 当前账本快照（只读）。 */
    getState: snapshot,

    /**
     * 记录一个数据帧。
     * @param {number} byteLength
     * @returns {object} 快照
     */
    onChunk(byteLength) {
      const size = Number(byteLength) || 0;
      receivedBytes += Math.max(0, size);
      // 已声明总量的情况下超量 ⇒ 记录溢出事实（不抛错：接线层要能回报对端并清理半成品）。
      if (expectedBytes !== null && receivedBytes > expectedBytes) overflowed = true;
      return snapshot();
    },

    /**
     * 记录 `q_done` 控制帧并给出**是否允许收尾**的判决。
     *
     * 幂等：重复的 `q_done` 返回同一判决（对端重发不会把已 settled 的状态改写）。
     *
     * @param {{bytes?: number, digest?: string}} [done]
     * @returns {{state: string, canFinalize: boolean, ...}}
     */
    onDone(done = {}) {
      const declared = Number(done?.bytes);
      if (Number.isFinite(declared) && declared >= 0) expectedBytes = declared;
      if (typeof done?.digest === 'string' && done.digest) lastDigest = done.digest;
      doneSeen = true;

      // 未声明总量：无从对齐。此时**允许**收尾（旧版对端行为），但把缺失如实标出。
      if (expectedBytes === null) {
        settled = true;
        return { ...snapshot(), state: RECV_SETTLE.COMPLETE, canFinalize: true, declaredKnown: false };
      }
      if (receivedBytes > expectedBytes) {
        return { ...snapshot(), state: RECV_SETTLE.OVERFLOW, canFinalize: false, declaredKnown: true };
      }
      if (receivedBytes < expectedBytes) {
        // 关键：**不 settle**。末帧可能仍在攒批器里，等它到达后由 onChunk 再次判定。
        return { ...snapshot(), state: RECV_SETTLE.INCOMPLETE, canFinalize: false, declaredKnown: true };
      }
      settled = true;
      return { ...snapshot(), state: RECV_SETTLE.COMPLETE, canFinalize: true, declaredKnown: true };
    },

    /**
     * 数据帧晚于 `q_done` 到达时再次判定（这是竞态的主路径）。
     * @returns {{state: string, canFinalize: boolean, ...}}
     */
    recheck() {
      if (!doneSeen || expectedBytes === null) {
        return { ...snapshot(), state: RECV_SETTLE.INCOMPLETE, canFinalize: false, declaredKnown: expectedBytes !== null };
      }
      if (receivedBytes > expectedBytes) {
        return { ...snapshot(), state: RECV_SETTLE.OVERFLOW, canFinalize: false, declaredKnown: true };
      }
      if (receivedBytes < expectedBytes) {
        return { ...snapshot(), state: RECV_SETTLE.INCOMPLETE, canFinalize: false, declaredKnown: true };
      }
      settled = true;
      return { ...snapshot(), state: RECV_SETTLE.COMPLETE, canFinalize: true, declaredKnown: true };
    },

    /** 是否已经收尾过（防止重复 finalize 造成二次入库）。 */
    isSettled() {
      return settled;
    },
  };
}

/**
 * 会话隔离账本（legacy 单次传输 vs peer 长连接）。
 *
 * 真实缺陷（HANDOFF §2.3 第 3 项）：legacy 与 peer 两条通道**共用**同一份
 * `incoming` / `closeSession()`。任一侧结束时调 `closeSession()` 会把另一侧**仍在用**
 * 的 sink 一起关掉（peer 模式下表现为「接收莫名其妙没了」）。
 *
 * 本原语把「谁的 sink」「谁的关闭」按会话 key 隔离，并保证：
 * 1. `close(key)` 只关闭该 key 名下的资源，绝不误关别的会话；
 * 2. `closeAll()` 是显式的全局收尾（页面隐藏/卸载），不是默认行为；
 * 3. `sink(key)` 返回该会话自己的 sink，未知 key 返回 null（不回落成「当前那个」）。
 *
 * @param {{onClose?: (key: string, sink: any) => void}} [options]
 */
export function createSessionRegistry({ onClose = null } = {}) {
  const sessions = new Map();
  const notify = typeof onClose === 'function' ? onClose : () => {};

  return {
    /**
     * 登记或更新一个会话的资源。
     * @param {string} key `legacy` / `peer`
     * @param {object} entry `{ sink?, sinkReady?, fileId?, ... }`
     * @returns {object} 该会话条目
     */
    set(key, entry) {
      const id = String(key);
      const next = entry && typeof entry === 'object' ? { ...entry } : {};
      sessions.set(id, next);
      return next;
    },

    /** 读取某会话条目；未知 key 返回 null（不回落、不猜测）。 */
    get(key) {
      return sessions.get(String(key)) || null;
    },

    /** 该会话的 sink；条目或 sink 缺失时返回 null。 */
    sink(key) {
      const entry = sessions.get(String(key));
      return entry && entry.sink ? entry.sink : null;
    },

    /** 清空某会话的 sink 引用（收尾后避免继续写入已关闭的 sink）。 */
    detach(key) {
      const entry = sessions.get(String(key));
      if (!entry) return null;
      const sink = entry.sink || null;
      entry.sink = null;
      return sink;
    },

    /**
     * 关闭并移除**指定会话**。其它会话一律不动。
     * @param {string} key
     * @returns {boolean} 是否真的关闭了某个会话
     */
    close(key) {
      const id = String(key);
      const entry = sessions.get(id);
      if (!entry) return false;
      sessions.delete(id);
      const sink = entry.sink || null;
      try {
        notify(id, sink);
      } catch { /* 收尾回调失败不得阻断关闭 */ }
      return true;
    },

    /**
     * 关闭全部会话（仅限显式全局收尾：页面卸载 / 用户主动断开全部）。
     * @returns {string[]} 被关闭的会话 key
     */
    closeAll() {
      const keys = [...sessions.keys()];
      for (const key of keys) this.close(key);
      return keys;
    },

    /** 当前活跃会话 key 列表。 */
    keys() {
      return [...sessions.keys()];
    },

    /** 是否仍有活跃会话。 */
    get size() {
      return sessions.size;
    },
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// 跨公网 WebRTC ICE（公共 STUN / 可选 TURN）与极轻信令交换客户端
// ─────────────────────────────────────────────────────────────────────────────

export const RTC_NET_STORAGE_KEY = 'st_pack_rtc_net_v1';

export const DEFAULT_PUBLIC_STUN_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
]);

export const DEFAULT_PUBLIC_STUN_URLS = Object.freeze(
  DEFAULT_PUBLIC_STUN_SERVERS.map((s) => s.urls),
);

/**
 * 解析并规范化 STUN 地址列表（支持多行/逗号/分号分隔，自动补全 stun: 前缀，去重）。
 * @param {string|string[]} input
 * @returns {string[]}
 */
export function parseStunServerList(input) {
  const rawList = Array.isArray(input)
    ? input
    : String(input || '').split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const normalized = /^(stuns?|turns?):/i.test(trimmed) ? trimmed : `stun:${trimmed}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function readRtcNetworkConfig(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const defaults = {
    stunServers: [...DEFAULT_PUBLIC_STUN_URLS],
    enablePublicStun: true,
    customIceServers: [],
    signalingUrl: '',
  };
  if (!storage || typeof storage.getItem !== 'function') return defaults;
  try {
    const raw = storage.getItem(RTC_NET_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const stunServers = Array.isArray(parsed?.stunServers)
      ? parseStunServerList(parsed.stunServers)
      : (parsed?.enablePublicStun === false ? [] : [...DEFAULT_PUBLIC_STUN_URLS]);
    return {
      stunServers,
      enablePublicStun: stunServers.length > 0,
      customIceServers: Array.isArray(parsed?.customIceServers) ? parsed.customIceServers : [],
      signalingUrl: typeof parsed?.signalingUrl === 'string' ? parsed.signalingUrl.trim().replace(/\/+$/, '') : '',
    };
  } catch {
    return defaults;
  }
}

export function saveRtcNetworkConfig(patch = {}, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const cur = readRtcNetworkConfig(storage);
  let stunServers = cur.stunServers;
  if (Array.isArray(patch.stunServers)) {
    stunServers = parseStunServerList(patch.stunServers);
  } else if (typeof patch.stunServers === 'string') {
    stunServers = parseStunServerList(patch.stunServers);
  } else if (patch.enablePublicStun === false) {
    stunServers = [];
  } else if (patch.enablePublicStun === true && stunServers.length === 0) {
    stunServers = [...DEFAULT_PUBLIC_STUN_URLS];
  }
  const next = {
    stunServers,
    enablePublicStun: stunServers.length > 0,
    customIceServers: Array.isArray(patch.customIceServers) ? patch.customIceServers : cur.customIceServers,
    signalingUrl: typeof patch.signalingUrl === 'string'
      ? patch.signalingUrl.trim().replace(/\/+$/, '')
      : cur.signalingUrl,
  };
  try {
    storage?.setItem?.(RTC_NET_STORAGE_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
  return next;
}

/**
 * 严格按显式配置解析 WebRTC ICE 服务器列表（零隐式硬编码回退）。
 * 只要传入 stunServers 数组，哪怕为空 []，也绝不悄悄补回默认 STUN。
 */
export function resolveRtcIceServers(cfg = {}) {
  const iceServers = [];
  if (Array.isArray(cfg?.stunServers)) {
    for (const url of parseStunServerList(cfg.stunServers)) {
      iceServers.push({ urls: url });
    }
  } else if (cfg?.enablePublicStun !== false && !('stunServers' in (cfg || {}))) {
    for (const s of DEFAULT_PUBLIC_STUN_SERVERS) iceServers.push({ urls: s.urls });
  }
  if (Array.isArray(cfg?.customIceServers)) {
    for (const entry of cfg.customIceServers) {
      if (entry && entry.urls) iceServers.push(entry);
    }
  }
  return { iceServers };
}

export async function createSignalingRoom(signalingUrl, offerCode, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(signalingUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置信令服务地址');
  const res = await fetchImpl(`${base}/v1/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ offerCode }),
  });
  if (!res.ok) throw new Error(`创建信令房间失败 (HTTP ${res.status})`);
  return res.json();
}

export async function fetchSignalingRoom(signalingUrl, roomCode, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(signalingUrl || '').trim().replace(/\/+$/, '');
  const code = String(roomCode || '').trim().toUpperCase();
  if (!base || !code) throw new Error('缺少信令地址或房间码');
  const res = await fetchImpl(`${base}/v1/room/${encodeURIComponent(code)}`, { method: 'GET' });
  if (!res.ok) throw new Error(`读取信令房间失败 (HTTP ${res.status})`);
  return res.json();
}

export async function submitSignalingAnswer(signalingUrl, roomCode, answerCode, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(signalingUrl || '').trim().replace(/\/+$/, '');
  const code = String(roomCode || '').trim().toUpperCase();
  if (!base || !code) throw new Error('缺少信令地址或房间码');
  const res = await fetchImpl(`${base}/v1/room/${encodeURIComponent(code)}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answerCode }),
  });
  if (!res.ok) throw new Error(`提交应答失败 (HTTP ${res.status})`);
  return res.json();
}
