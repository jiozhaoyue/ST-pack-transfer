/**
 * 编解码与摘要工具（纯逻辑，零 DOM / 零 Node 专有 API）。
 *
 * 存在原因：同一套「BOM 安全 JSON 解析」「Hex / Base64 转换」「SHA-256 摘要」
 * 在过去被分散复制在 `transform.js`、`plan-preview.js`、`pt-archive.js`、`s3-crypto.js`
 * 等多处，任一处修 bug 其余几处都不知道 —— 典型维护地狱。本模块把它们收成唯一真源。
 *
 * 三条硬约束：
 * 1. **纯前端优先**：不得 `import node:crypto` 或任何 Node 内置模块；
 * 2. **不假设安全上下文**：`crypto.subtle` 只在 HTTPS / localhost 存在，
 *    局域网 `http://192.168.x.x` 访问时为 `undefined`。旧实现在这种情况下直接抛
 *    `Cannot read properties of undefined (reading 'digest')`，整包校验失败 ——
 *    故本模块必须内置纯 JS SHA-256 降级（无 WebCrypto 也能算对）；
 * 3. **不猜**：拿不到字节就返回空串 / 抛明确错误，绝不返回假摘要。
 */

/** UTF-8 解码器：`fatal: false` 保证坏字节不抛，交给上层判空。 */
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });
/** 复用 UTF-8 编码器单例，避免大包转换热路径逐条新建实例。 */
const TEXT_ENCODER = new TextEncoder();

/**
 * BOM 安全的 UTF-8 → 文本解码。
 *
 * 为什么必须剥 BOM：Windows 上的编辑器 / PowerShell 重定向写出的 JSON 常带
 * `EF BB BF`，`JSON.parse` 遇到它直接抛 `Unexpected token`，而我们过去把它
 * 归成「包体损坏」，掩盖了真实原因（其实只是 BOM）。
 *
 * @param {Uint8Array|ArrayBuffer|string|null|undefined} input
 * @returns {string} 解码结果；输入不可解码时返回空串（不抛）
 */
export function decodeUtf8(input) {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return stripBom(input);
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    return '';
  }
  let text;
  try {
    text = TEXT_DECODER.decode(bytes);
  } catch {
    return '';
  }
  return stripBom(text);
}

/**
 * 去掉字符串开头的 BOM（`\uFEFF`）。
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * BOM 安全 + 容错的 JSON 解析（唯一真源）。
 *
 * 与旧实现的差别只在「更宽容但仍不猜」：
 * - 剥 BOM、剥首尾空白后再解析；
 * - 解析失败返回 `null`（调用方据此走各自降级），绝不返回半截对象；
 * - 输入是字符串时按原文解析，输入是字节时先 UTF-8 解码。
 *
 * @template T
 * @param {Uint8Array|ArrayBuffer|string|null|undefined} input
 * @returns {T|null} 解析结果；失败返回 null
 */
export function parseJsonSafe(input) {
  const text = decodeUtf8(input).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 序列化为 JSON 字节（UTF-8，无 BOM）。
 * @param {unknown} value
 * @param {number|null} [space] 缩进；null 表示紧凑输出
 * @returns {Uint8Array}
 */
export function encodeJson(value, space = null) {
  const text = space === null || space === undefined
    ? JSON.stringify(value)
    : JSON.stringify(value, null, space);
  return TEXT_ENCODER.encode(text === undefined ? 'null' : text);
}

/**
 * UTF-8 文本 → 字节。
 * @param {string} text
 * @returns {Uint8Array}
 */
export function encodeUtf8(text) {
  return TEXT_ENCODER.encode(typeof text === 'string' ? text : String(text ?? ''));
}

/* ── Hex ──────────────────────────────────────────────────────────── */

const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/**
 * 字节 → 小写十六进制串（唯一真源；避免各处 `padStart(2,'0')` 手写循环）。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {string}
 */
export function toHex(bytes) {
  const view = toUint8View(bytes);
  if (!view) return '';
  let out = '';
  for (let i = 0; i < view.length; i += 1) out += HEX_TABLE[view[i]];
  return out;
}

/**
 * 十六进制串 → 字节。
 * @param {string} hex 允许大小写与首尾空白；奇数长度视为非法
 * @returns {Uint8Array|null} 非法输入返回 null（不猜）
 */
export function fromHex(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/* ── Base64 ───────────────────────────────────────────────────────── */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  // URL-safe 变体（`-` `_`）一并接受：下载链路与 data URL 都常见
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

/**
 * 字节 → Base64（不依赖 Buffer / btoa，Node 与浏览器同源）。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {string}
 */
export function toBase64(bytes) {
  const view = toUint8View(bytes);
  if (!view) return '';
  if (view.length === 0) return '';
  let out = '';
  let i = 0;
  for (; i + 2 < view.length; i += 3) {
    const n = (view[i] << 16) | (view[i + 1] << 8) | view[i + 2];
    out += BASE64_ALPHABET[(n >> 18) & 63]
      + BASE64_ALPHABET[(n >> 12) & 63]
      + BASE64_ALPHABET[(n >> 6) & 63]
      + BASE64_ALPHABET[n & 63];
  }
  const rest = view.length - i;
  if (rest === 1) {
    const n = view[i] << 16;
    out += BASE64_ALPHABET[(n >> 18) & 63] + BASE64_ALPHABET[(n >> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (view[i] << 16) | (view[i + 1] << 8);
    out += BASE64_ALPHABET[(n >> 18) & 63]
      + BASE64_ALPHABET[(n >> 12) & 63]
      + BASE64_ALPHABET[(n >> 6) & 63]
      + '=';
  }
  return out;
}

/**
 * Base64 → 字节（容忍空白与 URL-safe 变体；非法字符一律判失败，不静默丢字节）。
 * @param {string} text
 * @returns {Uint8Array|null} 非法输入返回 null
 */
export function fromBase64(text) {
  if (typeof text !== 'string') return null;
  // 去空白与 data URL 前缀；`=` 只在结尾有意义
  let clean = text.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  const padIndex = clean.indexOf('=');
  if (padIndex !== -1) clean = clean.slice(0, padIndex);
  if (!clean) return new Uint8Array(0);
  if (clean.length % 4 === 1) return null; // 单余数不可能有合法编码
  const outLength = Math.floor((clean.length * 3) / 4);
  const out = new Uint8Array(outLength);
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    const value = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset] = (buffer >> bits) & 0xff;
      offset += 1;
    }
  }
  return offset === outLength ? out : out.subarray(0, offset);
}

/* ── 视图归一 ─────────────────────────────────────────────────────── */

/**
 * 把任意二进制载体归一为 Uint8Array 视图（**不复制**，零拷贝）。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|null|undefined} bytes
 * @returns {Uint8Array|null} 不支持的类型返回 null（不猜）
 */
export function toUint8View(bytes) {
  if (bytes === null || bytes === undefined) return null;
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

/**
 * 拷贝成**独立** Uint8Array。
 *
 * 只供确实需要独占缓冲的场合（如把子视图交给 `crypto.subtle.digest`）。
 * 旧 `pt-archive.js` 对每个条目先 `bytes.slice()` 再取 `.buffer`，
 * 等于每条目多驻留一份完整副本 —— GB 级包直接翻倍 RSS。本模块的
 * `sha256Hex()` 用 `toUint8View()` 零拷贝取视图，只有降级实现内部才复制。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {Uint8Array}
 */
export function copyBytes(bytes) {
  const view = toUint8View(bytes);
  if (!view) return new Uint8Array(0);
  return view.slice();
}

/* ── SHA-256 ──────────────────────────────────────────────────────── */

/**
 * 纯 JS SHA-256（FIPS 180-4）。
 *
 * 为什么必须有它：`crypto.subtle` 只在**安全上下文**（HTTPS / localhost / file://）
 * 存在。手机通过局域网 `http://192.168.x.x:3040` 打开本工具时 `crypto.subtle` 为
 * `undefined`，旧 `pt-archive.js` 直接 `crypto.subtle.digest(...)` ⇒
 * `TypeError: Cannot read properties of undefined`，PT 归档导入在第一步就崩，
 * 用户只看到一句无意义的技术错误。降级实现把这条路修通。
 *
 * @param {Uint8Array} view 已归一视图（不修改入参）
 * @returns {Uint8Array} 32 字节摘要
 */
function sha256Fallback(view) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLength = view.length * 8;
  // 填充：0x80 + 若干 0x00，使长度 ≡ 56 (mod 64)，再补 8 字节大端位长
  const paddedLength = (((view.length + 9) + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(view);
  padded[view.length] = 0x80;
  // 位长写入最后 8 字节（大端）。JS 数字安全整数上限 2^53，超过需拆高低位。
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  const tail = paddedLength - 8;
  padded[tail] = (high >>> 24) & 0xff;
  padded[tail + 1] = (high >>> 16) & 0xff;
  padded[tail + 2] = (high >>> 8) & 0xff;
  padded[tail + 3] = high & 0xff;
  padded[tail + 4] = (low >>> 24) & 0xff;
  padded[tail + 5] = (low >>> 16) & 0xff;
  padded[tail + 6] = (low >>> 8) & 0xff;
  padded[tail + 7] = low & 0xff;

  const w = new Uint32Array(64);
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i += 1) {
    out[i * 4] = (h[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (h[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (h[i] >>> 8) & 0xff;
    out[i * 4 + 3] = h[i] & 0xff;
  }
  return out;
}

/**
 * 当前环境是否具备 WebCrypto 摘要能力（HTTPS / localhost 才有）。
 * @returns {boolean}
 */
export function hasSubtleDigest() {
  try {
    return typeof globalThis?.crypto?.subtle?.digest === 'function';
  } catch {
    return false;
  }
}

/**
 * SHA-256 摘要，小写 hex 输出。
 *
 * 策略：能用 `crypto.subtle` 就用（浏览器原生，快且不占主线程太久），
 * 否则退纯 JS —— 结果必须**逐位一致**，否则「同包校验」会在两种环境下结论相反。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} input 字符串按 UTF-8 编码
 * @returns {Promise<string>} 64 字符小写 hex
 */
export async function sha256Hex(input) {
  const view = typeof input === 'string' ? encodeUtf8(input) : toUint8View(input);
  if (!view) throw new TypeError('sha256Hex: 输入必须是字节或字符串');
  if (hasSubtleDigest()) {
    try {
      // 零拷贝路径：整块视图直接取 buffer（byteOffset/byteLength 对齐时）
      const buffer = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
        ? view.buffer
        : view.slice().buffer; // 子视图只能复制，绝不把整块底层缓冲交给摘要
      const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
      return toHex(new Uint8Array(digest));
    } catch {
      // 某些环境存在 subtle 但拒绝非安全上下文调用 ⇒ 落到纯 JS，不让导入失败
    }
  }
  return toHex(sha256Fallback(view));
}
