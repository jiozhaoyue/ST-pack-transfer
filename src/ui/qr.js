/**
 * 二维码适配器（正式侧）
 *
 * 编码：**静态 ESM 导入**本地 `qrcode-generator`（vendor 末尾追加了 `export default qrcode`）。
 * 不再向 `document.head` 注入 classic script——宿主里其它扩展可能占用 `window.qrcode`，
 * 或 CSP 拒绝动态脚本，旧实现会静默返回空串，导致局域网互传不显示二维码（2026-11-17 事故）。
 *
 * 解码：**双引擎**。
 *   1. 原生 `BarcodeDetector`（Chromium 系自带、GPU 加速）——可用时优先，连 jsQR 都不用加载；
 *   2. 本地 `jsQR`（UMD，扫码时以 classic `<script>` 注入）——其它内核的通用回退。
 *
 * 图片解码（`decodeImageSource` / `decodeImageFile`）是**非安全上下文**的救命通道：
 * 手机经 `http://192.168.x.x` 打开时浏览器禁用 `getUserMedia`，但「系统相机拍照 / 相册选图」
 * 仍然可用，本模块把图片离线解成二维码文本，全程零网络。
 */

import qrcodeFactory from '../vendor/qrcode-generator.js';
import { t } from '../i18n/index.js';
import { PICKUP_PREFIX } from '../core/lan-transfer.js';

/** 不可见字符与全部空白：部分扫码器会给长码插换行，粘贴也可能带零宽字符。 */
const INVISIBLE_AND_SPACE = /[\s\u200b-\u200d\ufeff]+/g;

/**
 * 归一化待识别文本：去 BOM、零宽字符与所有空白，并把**前缀**统一成大写。
 *
 * 为什么只大写前缀：base64url 负载大小写敏感，动它就把码改坏了；
 * 而 `decodePickupCode` 要求 `parts[0] === PICKUP_PREFIX` 精确匹配，
 * 所以「扫码器把前缀改写成小写」必须在归一化这一步修好，否则
 * 识别成功却解析失败，用户只看到一句莫名其妙的错误。
 */
export function normalizeCodeText(text) {
  if (typeof text !== 'string') return '';
  const compact = text.replace(INVISIBLE_AND_SPACE, '');
  if (!compact) return '';
  const head = `${PICKUP_PREFIX}.`;
  const lead = compact.slice(0, head.length);
  if (lead.length === head.length && lead.toUpperCase() === head.toUpperCase()) {
    return PICKUP_PREFIX + compact.slice(PICKUP_PREFIX.length);
  }
  return compact;
}

const PREFIX_PATTERN = String(PICKUP_PREFIX).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 合法负载：`<PREFIX>.<z|n>.<base64url>`。
 * 前缀按**大小写不敏感**匹配——同一张码被不同扫码器/输入法改写大小写时不应被判成「别人的码」。
 */
const OUR_CODE = new RegExp(`^${PREFIX_PATTERN}\\.(?:z|n)\\.[A-Za-z0-9_\\-+/=]+$`, 'i');

/** 扫码识别框判定：文本是否本工具的局域网取件码（`SZC1.<flag>.<body>`）。 */
export function isOurCode(text) {
  const normalized = normalizeCodeText(text);
  return normalized.length > 0 && OUR_CODE.test(normalized);
}

const VENDOR = {
  decode: new URL('../vendor/jsqr.js', import.meta.url),
};

let loading = null;

/** 编码器是否可用（纯 ESM，恒可用；保留函数供调用方显式判断）。 */
export function encodeReady() {
  return typeof qrcodeFactory === 'function';
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') { reject(new Error(t('qr.noDocument'))); return; }
    const script = document.createElement('script');
    script.src = url.href;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(t('qr.loadFailed')));
    // dom-scope:allow classic vendor 脚本必须挂到 document.head 才能得到全局 window.qrcode / window.jsQR；文件为本仓本地副本，不写宿主节点
    document.head.appendChild(script);
  });
}

/** 确保扫码解码库就绪；失败后允许下次重试。生成二维码不依赖本函数。 */
export function ready() {
  if (typeof window === 'undefined') return Promise.reject(new Error(t('qr.noWindow')));
  if (typeof window.jsQR === 'function') return Promise.resolve();
  if (loading) return loading;
  loading = loadScript(VENDOR.decode).then(() => {
    if (typeof window.jsQR !== 'function') throw new Error(t('qr.decodeUnavailable'));
  }).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * 引擎探测：原生 BarcodeDetector 优先，jsQR 兜底
 * ───────────────────────────────────────────────────────────────────────────── */

/** 原生 BarcodeDetector 构造器；不存在或不支持 `qr_code` 时为 null。 */
function nativeDetectorCtor() {
  const Ctor = typeof window !== 'undefined' ? window.BarcodeDetector : undefined;
  if (typeof Ctor !== 'function') return null;
  try {
    /* 规范允许 `getSupportedFormats()` 缺席（旧实现），此时按「支持」处理，
       真实能力在 `detect()` 抛错时由 `decodeWithNative` 如实降级。 */
    if (typeof Ctor.getSupportedFormats === 'function') {
      const formats = Ctor.getSupportedFormats();
      if (Array.isArray(formats) && !formats.includes('qr_code')) return null;
    }
  } catch {
    return null;
  }
  return Ctor;
}

/** 原生引擎是否可用（同步探测，不加载任何脚本）。 */
export function nativeDecodeReady() {
  return nativeDetectorCtor() !== null;
}

let detector = null;
let detectorCtor = null;

/**
 * 惰性创建唯一 detector 实例：每帧新建会让原生实现反复初始化，拖慢检测。
 *
 * 缓存跟着**构造器**走：宿主后来才装上 polyfill、或页面切换实现时自动重建，
 * 不会把「第一次探测到的空结果」永远钉死。
 */
function getDetector() {
  const Ctor = nativeDetectorCtor();
  if (!Ctor) {
    detector = null;
    detectorCtor = null;
    return null;
  }
  if (detector && detectorCtor === Ctor) return detector;
  try {
    detector = new Ctor({ formats: ['qr_code'] });
    detectorCtor = Ctor;
  } catch {
    detector = null;
    detectorCtor = null;
  }
  return detector;
}

/** 从 detector 结果里取第一条非空文本。 */
function firstResultText(results) {
  if (!Array.isArray(results)) return '';
  for (const item of results) {
    const raw = typeof item?.rawValue === 'string' ? item.rawValue : '';
    if (raw) return raw;
  }
  return '';
}

/** 用原生引擎解一张图源（ImageBitmap / canvas / video / img 皆可）。 */
async function decodeWithNative(source) {
  const det = getDetector();
  if (!det) return '';
  try {
    return firstResultText(await det.detect(source));
  } catch {
    /* 图片过大或格式不受支持：交给 jsQR，不让一条异常打断解码链。 */
    return '';
  }
}

/** 用 jsQR 解一张 ImageData。库未加载时先按需加载，加载失败返回空串。 */
async function decodeWithJsQr(imageData) {
  if (!imageData) return '';
  try {
    await ready();
  } catch {
    return '';
  }
  const decode = typeof window !== 'undefined' ? window.jsQR : undefined;
  if (typeof decode !== 'function') return '';
  try {
    const hit = decode(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' });
    return typeof hit?.data === 'string' ? hit.data : '';
  } catch {
    return '';
  }
}

/** 解码库失败后的退避截止时间：避免实时循环里每帧都重新注入一次 <script>。 */
let decoderBackoffUntil = 0;
const DECODER_RETRY_MS = 15000;

/** 退避期内直接用 jsQR，不再尝试加载（返回 false 表示该跳帧）。 */
async function decodeWithJsQrThrottled(imageData) {
  if (Date.now() < decoderBackoffUntil) return '';
  try {
    await ready();
  } catch {
    decoderBackoffUntil = Date.now() + DECODER_RETRY_MS;
    return '';
  }
  return decodeWithJsQr(imageData);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * 图片解码：非安全上下文（http 局域网 IP）的唯一可用通道
 * ───────────────────────────────────────────────────────────────────────────── */

/** 单边上限：超过就等比缩到这个尺寸内。手机原图 4000px 直接进 jsQR 会卡死主线程。 */
export const IMAGE_MAX_SIDE = 1600;

/** 计算等比缩放后的画布尺寸；取整后至少 1px。 */
export function fitImageSize(width, height, maxSide = IMAGE_MAX_SIDE) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  if (!w || !h) return { width: 0, height: 0 };
  const limit = Math.max(1, Math.floor(Number(maxSide) || IMAGE_MAX_SIDE));
  const scale = Math.min(1, limit / Math.max(w, h));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * 实时取帧的边长上限。
 *
 * 手机后置摄像头默认会给出 1920×1080 乃至 4032×3024。后者单帧 ImageData
 * 约 4032×3024×4 ≈ 48 MB，而 `tick` 是 rAF 连续循环——每帧都新建一份这么大的
 * 缓冲区，几帧之内移动端标签页就被系统 OOM 杀掉（用户实测现象：一打开摄像头
 * 浏览器直接闪退）。二维码识别不需要原始分辨率：1600 边长的码仍然清晰可解。
 */
export const FRAME_MAX_SIDE = 640;

/**
 * 摄像头请求约束。
 *
 * 一味要 `ideal` 会在某些机型上选到最高分辨率；同时明确给出 `width/height ideal`
 * 与 `frameRate ideal`，让浏览器选出「够辨认二维码但显存/内存友好」的轨道。
 * `facingMode: 'environment'` 保留（扫别人的码用后置）。
 */
const CAMERA_CONSTRAINTS = Object.freeze({
  facingMode: { ideal: 'environment' },
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
});

/**
 * 把任意图片源绘制成缩放后的 ImageData 候选**生成器**。
 *
 * 单次解码对「拍歪的/带大留白的照片」容错有限，故额外产出一张中心裁切候选：
 * 两轮解码都失败才判失败，避免用户重拍十几次。
 *
 * 用生成器而不是一次性返回数组：1600 边长的一张 ImageData 约 10 MB，
 * 一次性构造两张就让手机端同时驻留 20 MB。生成器让调用方**解完一张再取下一张**，
 * 峰值只保留一份，解码失败也不会把上一份死在内存里等 GC。
 */
function* imageDataCandidates(source) {
  if (typeof document === 'undefined') return;
  const width = Number(source?.width || source?.naturalWidth || source?.videoWidth) || 0;
  const height = Number(source?.height || source?.naturalHeight || source?.videoHeight) || 0;
  if (!width || !height) return;
  const target = fitImageSize(width, height);
  if (!target.width || !target.height) return;

  const canvas = document.createElement('canvas');
  canvas.width = target.width;
  canvas.height = target.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  try {
    ctx.drawImage(source, 0, 0, target.width, target.height);
  } catch {
    return;
  }

  try {
    yield ctx.getImageData(0, 0, target.width, target.height);
  } catch {
    return;
  }

  /* 中心裁切候选：边长取短边，覆盖用户「码没摆正/离太远」的常见情况。 */
  const side = Math.min(target.width, target.height);
  if (side > 0 && (target.width > side || target.height > side)) {
    const x = Math.floor((target.width - side) / 2);
    const y = Math.floor((target.height - side) / 2);
    try {
      yield ctx.getImageData(x, y, side, side);
    } catch {
      /* 第二个候选拿不到不影响第一个 */
    }
  }
}

/**
 * 解码任意图片源（ImageBitmap / HTMLImageElement / HTMLCanvasElement / HTMLVideoElement）。
 *
 * 返回**归一化前**的原始文本（调用方负责 `isOurCode` 判定），识别不到返回 `null`。
 * 全程离线：不联网、不上传、不写宿主存储。
 *
 * @param {*} source 图片源
 * @returns {Promise<string|null>}
 */
export async function decodeImageSource(source) {
  if (!source) return null;

  /* 原生引擎直接吃图片源，不用先画布化——快一个数量级。 */
  const nativeText = await decodeWithNative(source);
  if (nativeText) return nativeText;

  /* 逐张产出、解完即弃：任一候选命中立即返回，不再把后续大缓冲构造出来。 */
  for (const imageData of imageDataCandidates(source)) {
    const text = await decodeWithJsQr(imageData);
    if (text) return text;
  }
  return null;
}

/** `createImageBitmap` 解出的位图用完必须释放，否则手机端连续拍照会暴涨内存。 */
function releaseBitmap(bitmap) {
  try { bitmap?.close?.(); } catch { /* 已释放或不支持 */ }
}

/** 用 `<img>` + ObjectURL 读图（`createImageBitmap` 缺失或失败时的回退）。 */
function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') { reject(new Error(t('qr.noDocument'))); return; }
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      reject(new Error(t('qr.imageUnsupported')));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    const cleanup = () => { try { URL.revokeObjectURL(url); } catch { /* 已释放 */ } };
    img.onload = () => { cleanup(); resolve(img); };
    img.onerror = () => { cleanup(); reject(new Error(t('qr.imageDecodeFailed'))); };
    try {
      img.src = url;
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

/**
 * 解码用户选的图片文件（系统相机拍的照片或相册里的二维码截图）。
 *
 * @param {Blob|File} file 图片文件
 * @returns {Promise<string|null>} 识别到的原始文本；非图片/读不出/无码时抛错或返回 null
 */
export async function decodeImageFile(file) {
  if (!file) return null;
  if (typeof document === 'undefined') throw new Error(t('qr.noDocument'));

  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      bitmap = null;
    }
    if (bitmap) {
      try {
        return await decodeImageSource(bitmap);
      } finally {
        releaseBitmap(bitmap);
      }
    }
  }

  const img = await loadImageElement(file);
  return decodeImageSource(img);
}

/** 同步生成 SVG；编码失败返回空串，调用方据此显示明确占位（粘贴始终可用）。 */
export function encodeSvg(text) {
  if (typeof qrcodeFactory !== 'function') return '';
  try {
    // 纠错等级 L：容量最大，避免长取件码在 M 级直接溢出（版本 40-L 可容纳约 2.9 KB）。
    const q = qrcodeFactory(0, 'L');
    q.addData(String(text || ''));
    q.make();
    return q.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
  } catch {
    return '';
  }
}

/**
 * 把 `getUserMedia` 的异常翻译成**结构化原因**，供控制器决定兜底通道文案。
 *
 * 返回 `{ reason, detail }`：`reason` 是稳定枚举，`detail` 是原始可读信息。
 * 不在这里拼中文提示——文案一律走 i18n，本函数只负责归因。
 */
export function classifyCameraError(err) {
  const name = String(err?.name || '');
  const message = String(err?.message || '');
  if (name === 'NotAllowedError' || name === 'SecurityError') return { reason: 'permission', detail: message };
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return { reason: 'nocamera', detail: message };
  if (name === 'NotReadableError' || name === 'AbortError') return { reason: 'busy', detail: message };
  if (name === 'TypeError') return { reason: 'insecure', detail: message };
  return { reason: 'unknown', detail: message || name };
}

/**
 * 摄像头是否可能可用（安全上下文 + mediaDevices 齐备）。
 *
 * 注意：**返回 false 不是错误**，调用方应切兜底通道（拍照/选图），不要关掉扫码层。
 */
export function cameraSupported() {
  if (typeof window !== 'undefined' && window.isSecureContext === false) return false;
  if (typeof navigator === 'undefined') return false;
  return typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/**
 * 调摄像头扫二维码。返回停止函数；任何失败都经 `onError` 如实上报，
 * 粘贴输入不受影响。所有等待/循环都有明确出口。
 *
 * `onError` 第一个参数是**可读文案**（向后兼容旧调用方），第二个参数是结构化原因。
 */
export async function scan({ video, canvas, onResult, onError, onDetect, signal } = {}) {
  if (signal?.aborted) return () => {};
  if (!video) {
    onError?.(t('qr.canvasUnavailable'), { reason: 'nocanvas', detail: '' });
    return () => {};
  }
  if (!cameraSupported()) {
    const insecure = typeof window !== 'undefined' && window.isSecureContext === false;
    onError?.(t('qr.cameraUnsupported'), { reason: insecure ? 'insecure' : 'nocamera', detail: '' });
    return () => {};
  }

  /* 原生引擎可用时省掉 jsQR 预加载（少一个 257KB 脚本）；
     但**不能省掉 jsQR 兜底本身**：原生 detector 对图片源尺寸/格式挑剔，实时帧也可能连续抛错。
     因此只在原生不可用时预加载，原生可用时仍保留「已就绪则兜这一帧」的懒加载回退路径。 */
  const nativeDetector = getDetector();
  if (!nativeDetector) {
    /* 只有必须走 jsQR 时才需要画布：缺画布就如实报错，不静默卡死。 */
    if (!canvas) {
      onError?.(t('qr.canvasUnavailable'), { reason: 'nocanvas', detail: '' });
      return () => {};
    }
    try {
      await ready();
    } catch (err) {
      onError?.(err?.message || t('qr.unavailable'), { reason: 'decoder', detail: String(err?.message || '') });
      return () => {};
    }
    if (signal?.aborted) return () => {};
  }
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS });
  } catch (err) {
    const info = classifyCameraError(err);
    onError?.(t('qr.cameraFailed', { msg: info.detail || t('qr.permissionDenied') }), info);
    return () => {};
  }

  if (signal?.aborted) {
    try { stream?.getTracks().forEach((track) => track.stop()); } catch {}
    try { video.srcObject = null; } catch {}
    return () => {};
  }

  video.srcObject = stream;
  /* 播放失败必须如实上报并释放轨道：此前写成 `catch(() => {})` 完全吞错，
     用户看到的是纯黑取景框 + 摄像头指示灯亮着、永远不识别也没有任何原因提示。
     `NotAllowedError`（自动播放策略）与 `NotReadableError`（设备被占用）在这里都会出现。 */
  try {
    await video.play();
  } catch (err) {
    try { stream?.getTracks().forEach((track) => track.stop()); } catch { /* 已停止 */ }
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    const info = classifyCameraError(err);
    /* 自动播放被拒：归类为 busy（设备/页面策略占用），提示用户点一下页面或换兜底通道。 */
    const reason = info.reason === 'unknown' ? 'busy' : info.reason;
    onError?.(t('qr.cameraFailed', { msg: info.detail || t('qr.permissionDenied') }), {
      reason,
      detail: info.detail,
    });
    return () => {};
  }

  if (signal?.aborted) {
    try { stream?.getTracks().forEach((track) => track.stop()); } catch {}
    try { video.srcObject = null; } catch {}
    try { video.pause(); } catch {}
    return () => {};
  }

  let stopped = false;
  let raf = 0;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    /* 解绑 abort 监听：不摘掉的话，同一个 controller 被复用时会越积越多，
       每次 abort 都触发一串已废弃的 stop（闭包里还提着已停止的流）。 */
    if (signal) {
      try { signal.removeEventListener('abort', stop); } catch { /* 已解绑 */ }
    }
    try { stream?.getTracks().forEach((track) => track.stop()); } catch { /* 已停止 */ }
    try { video.srcObject = null; } catch { /* 已失效 */ }
    try { video.pause(); } catch {}
  };

  if (signal) {
    signal.addEventListener('abort', stop, { once: true });
  }

  /** 原生引擎可用时直接吃 video 元素，省掉每帧 canvas 读回（手机端最贵的一步）。 */
  const tryNativeFrame = async () => {
    if (!nativeDetector) return '';
    try {
      return firstResultText(await nativeDetector.detect(video));
    } catch {
      /* 单帧失败不致命：下一帧再试，必要时交给 jsQR */
      return '';
    }
  };

  /**
   * 把当前帧读成 ImageData（只在真要用 jsQR 时调用）。
   *
   * 必须按 `FRAME_MAX_SIDE` 等比缩放后再读回：直接按 `videoWidth/videoHeight`
   * 读原始尺寸时，单帧可占 40MB 以上，rAF 循环几帧就把移动端标签页撑爆。
   * 缩放后 canvas 尺寸锁定，反复复用同一块画布，不再每帧分配新缓冲区。
   */
  const grabFrame = () => {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    const fit = fitImageSize(width, height, FRAME_MAX_SIDE);
    if (!fit.width || !fit.height) return null;
    if (canvas.width !== fit.width || canvas.height !== fit.height) {
      canvas.width = fit.width;
      canvas.height = fit.height;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, fit.width, fit.height);
    try {
      return ctx.getImageData(0, 0, fit.width, fit.height);
    } catch {
      /* 画布被宿主策略污染 / 上下文丢失：本帧判失败，交给下一帧 */
      return null;
    }
  };

  let ticking = false;
  /* 原生引擎连续空帧计数：达到阈值就懒加载一次 jsQR 兜底。
     原生 detector 在某些机型/光照下会长期返回空数组却不抛错，此时只有 jsQR 能救；
     预加载会白付 257KB，故按帧数触发，且只尝试一次。 */
  let nativeMisses = 0;
  let jsQrFallbackTried = !nativeDetector;
  const NATIVE_MISS_LIMIT = 30;
  /* 检测节流：rAF 满速 60fps 对二维码识别毫无必要，反而把移动端 CPU 打满、
     加重发热与掉帧。按真实时间戳限制到 ~12fps——远高于二维码被举稳所需的频率，
     解码失败率几乎不变，CPU/内存压力下降一个数量级。 */
  const DETECT_INTERVAL_MS = 80;
  let lastDetectAt = 0;
  const tick = async () => {
    if (stopped) return;
    if (ticking) {
      raf = requestAnimationFrame(tick);
      return;
    }
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    if (now - lastDetectAt < DETECT_INTERVAL_MS) {
      raf = requestAnimationFrame(tick);
      return;
    }
    lastDetectAt = now;
    if (video.readyState >= 2) {
      ticking = true;
      let raw = '';
      try {
        raw = await tryNativeFrame();
        if (!raw && nativeDetector) {
          nativeMisses += 1;
          if (!jsQrFallbackTried && nativeMisses >= NATIVE_MISS_LIMIT) {
            jsQrFallbackTried = true;
            /* 加载失败不抛：`decodeWithJsQrThrottled` 自带退避与空串回退。 */
            ready().catch(() => {});
          }
        } else if (raw) {
          nativeMisses = 0;
        }
        /* 原生没命中也别急着注入脚本：只在 jsQR 已就绪时兜这一帧。 */
        if (!raw && typeof window.jsQR === 'function') {
          const imageData = grabFrame();
          if (imageData) raw = await decodeWithJsQrThrottled(imageData);
        }
      } catch {
        raw = '';
      } finally {
        ticking = false;
      }
      if (stopped) return;
      if (raw) {
        /* 每帧命中都上报，驱动识别框三态提示。onDetect 返回 false 表示"非本工具码，继续扫"；
           未传 onDetect 或返回非 false 则接受：停流 + onResult（保持旧行为的即时跳出）。 */
        const accept = onDetect ? onDetect(raw) !== false : true;
        if (!accept) {
          raf = requestAnimationFrame(tick);
          return;
        }
        stop();
        onResult?.(raw);
        return;
      }
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return stop;
}

export const qr = {
  ready,
  encodeReady,
  encodeSvg,
  scan,
  isOurCode,
  normalizeCodeText,
  cameraSupported,
  classifyCameraError,
  nativeDecodeReady,
  decodeImageSource,
  decodeImageFile,
};
