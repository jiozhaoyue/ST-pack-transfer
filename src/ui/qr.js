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

/**
 * 判断当前运行环境是否禁用原生 `BarcodeDetector`（纯函数，便于单测）。
 *
 * 2026-12-15 真机崩溃根因（`com.luker.app` Android 16 / SystemWebView 151）：
 * Android SystemWebView 暴露了 `window.BarcodeDetector`，但调用 `getSupportedFormats()`
 * 或 `new BarcodeDetector()` / `detect()` 时会触发 `bindBarcodeDetectionProvider`，
 * 在未声明 `com.google.android.gms.version` meta-data 的原生套壳 APK 中直接于
 * `Chrome_InProcGpuThread` 抛未捕获 JNI 异常 `GooglePlayServicesMissingManifestValueException`
 * 导致整个 App 进程瞬时闪退（JS try/catch 无法拦截）。
 * 因此在 Android（含所有 Android WebView / 无 GMS 机型）一律禁用原生 BarcodeDetector，
 * 统一走内置离线 `jsQR`，彻底消除闪退。
 */
export function isUnsafeNativeBarcodeEnv(ua) {
  const raw = typeof ua === 'string'
    ? ua
    : (typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '');
  if (!raw) return false;
  if (/;\s*wv\)/i.test(raw)) return true;
  if (/\bAndroid\b/i.test(raw)) return true;
  return false;
}

/** 原生 BarcodeDetector 构造器；不存在、不支持 `qr_code` 或处于 Android WebView 闪退环境时为 null。 */
function nativeDetectorCtor() {
  if (isUnsafeNativeBarcodeEnv()) return null;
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
 * 手机多摄机型（华为/小米/三星等）在 Android WebView 下仅给 `facingMode: environment`
 * 或偏低 `ideal` 时，约束选择器可能落到超广角/微距等定焦副摄（预览糊、近距扫码必糊）。
 * 这里把 `ideal` 抬到 1080p 级别促使选择主摄，但**只带 `ideal`、不设 `max` 硬上限**：
 * 4K/8K 流不被拦截，也不会因竖屏/低端机过约束直接失败；`OverconstrainedError` 时由
 * `scan()` 退回仅 `facingMode` 重试。真正的内存保护在绘制侧：无论流多大都缩到
 * `FRAME_MAX_SIDE=640` 复用画布再解码。
 */
const CAMERA_CONSTRAINTS = Object.freeze({
  facingMode: { ideal: 'environment' },
  width: { ideal: 1920 },
  height: { ideal: 1080 },
  frameRate: { ideal: 30 },
});

/** 低分辨率流向上协商的目标长边（只升不降；已有 ≥ 此值的流不触发任何分辨率约束）。 */
export const CAMERA_TARGET_LONG_SIDE = 1920;

/** 副摄标签特征：广角/超广角/微距/景深/长焦/单色等定焦或低质镜头。 */
const SECONDARY_LENS_PATTERN = /(ultra[\s-]?wide|wide[\s-]?angle|ultrawide|macro|depth|tele(?:photo)?|mono(?:chrome)?|fisheye|periscope|广角|超广角|微距|景深|长焦|黑白)/i;
/** 主摄标签特征：Android Chromium 常见 `camera2 0, facing back`，以及 main/primary/主摄。 */
const MAIN_LENS_PATTERN = /(camera2?\s*0\b|\bmain\b|\bprimary\b|back[^,]*\b0\b|主摄|主摄像头)/i;
/** 后置标签特征（中文/英文 WebView 均有）。 */
const BACK_LENS_PATTERN = /(facing\s*back|\bback\b|environment|rear|后置|后摄|背面)/i;

/**
 * 从设备列表里挑出后置主摄 deviceId（纯函数，便于单测）。
 *
 * 仅在证据充分时返回可切换目标，避免把正常主摄误切成别的后置镜头：
 * - 当前标签明显是副摄（广角/微距/景深等）→ 切到主摄（优先 `camera2 0`/main/主摄）；
 * - 存在明确主摄标签且当前不是它 → 切到主摄；
 * - 标签为空（未授权/不可读）或无任何后置标记 → 返回空串，不做猜测。
 */
export function pickMainRearCamera(devices, current = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const cameras = list.filter((d) => d
    && d.kind === 'videoinput'
    && typeof d.deviceId === 'string'
    && d.deviceId.length > 0
    && typeof d.label === 'string'
    && d.label.trim().length > 0);
  if (cameras.length <= 1) return '';
  const currentId = String(current?.deviceId || '');
  const currentLabel = String(current?.label || '').toLowerCase();
  const back = cameras.filter((d) => BACK_LENS_PATTERN.test(d.label.toLowerCase()));
  if (!back.length) return '';

  const isSecondary = (d) => SECONDARY_LENS_PATTERN.test(d.label.toLowerCase());
  const main = back.find((d) => MAIN_LENS_PATTERN.test(d.label.toLowerCase()) && !isSecondary(d)) || null;
  const currentIsSecondary = Boolean(currentLabel) && SECONDARY_LENS_PATTERN.test(currentLabel);
  if (!main && !currentIsSecondary) return '';
  const target = main || back.find((d) => !isSecondary(d)) || null;
  if (!target) return '';
  if (currentId && target.deviceId === currentId) return '';
  if (currentLabel && target.label.toLowerCase() === currentLabel) return '';
  if (currentLabel && MAIN_LENS_PATTERN.test(currentLabel) && !currentIsSecondary) return '';
  return target.deviceId;
}

/**
 * 低分辨率轨道向上协商约束（纯函数，便于单测）。
 *
 * 手机全屏取景在 720p/480p 流下会被高 DPI 屏放大成糊屏；当实际长边低于
 * `CAMERA_TARGET_LONG_SIDE` 时，按当前横竖屏方向与能力上限推导一个更高的 `ideal`
 * 尺寸（只带 ideal，不设 min/max）；已是 1080p/4K 及以上的流返回 `null`，**绝不降采样**。
 */
export function buildResolutionUpgrade(settings, caps) {
  const width = Math.round(Number(settings?.width) || 0);
  const height = Math.round(Number(settings?.height) || 0);
  if (width <= 0 || height <= 0) return null;
  const longSide = Math.max(width, height);
  if (longSide >= CAMERA_TARGET_LONG_SIDE) return null;
  let scale = CAMERA_TARGET_LONG_SIDE / longSide;
  const capW = Number(caps?.width?.max) || 0;
  const capH = Number(caps?.height?.max) || 0;
  if (capW > 0) scale = Math.min(scale, capW / width);
  if (capH > 0) scale = Math.min(scale, capH / height);
  const targetW = Math.floor((width * scale) / 2) * 2;
  const targetH = Math.floor((height * scale) / 2) * 2;
  if (targetW <= 0 || targetH <= 0) return null;
  if (targetW <= width && targetH <= height) return null;
  return { width: { ideal: targetW }, height: { ideal: targetH } };
}

/** 摄像头取流、预览播放与解码库加载的有界等待上限：权限弹窗/驱动卡死必须有界退出。 */
export const CAMERA_START_TIMEOUT_MS = 15000;
export const CAMERA_PLAY_TIMEOUT_MS = 8000;
export const DECODER_READY_TIMEOUT_MS = 10000;

/** 停止媒体流全部轨道；任何清理路径都必须幂等且不抛错。 */
function stopStreamTracks(stream) {
  try {
    stream?.getTracks?.().forEach((track) => { try { track.stop(); } catch { /* 已停止 */ } });
  } catch { /* 无轨道或宿主元素已失效 */ }
}

/**
 * 轨道级清晰度调优：
 * 1. 仅在当前流长边不足 `CAMERA_TARGET_LONG_SIDE`（480p/720p）且能力允许时，发一次
 *    保持横竖屏方向的向上协商 `ideal` 约束（1080p 级别）；已是 1080p/4K/8K 的流绝不发
 *    分辨率约束、不做任何降采样（防内存峰值仍由绘制侧统一 640 画布承担）。
 * 2. 连续自动对焦：Android WebView 的能力表经常不暴露 `focusMode`，但仍接受
 *    `applyConstraints`。因此能力表缺失时也乐观尝试，先 `advanced` 再顶层写法；
 *    能力表明确不支持 continuous 时跳过。全程有界等待 + 响应取消，失败静默保留原流。
 */
async function tuneStreamTracks(stream, signal) {
  const track = stream?.getVideoTracks?.()?.[0] || null;
  if (!track || typeof track.applyConstraints !== 'function') return;

  const readSettings = () => {
    try {
      return typeof track.getSettings === 'function' ? (track.getSettings() || null) : null;
    } catch {
      return null;
    }
  };
  let settings = readSettings();
  let caps = null;
  try {
    if (typeof track.getCapabilities === 'function') caps = track.getCapabilities() || null;
  } catch { caps = null; }

  if (signal?.aborted) return;

  /* 1. 低分辨率向上协商（只升不降；失败/超时保留原流） */
  const upgrade = buildResolutionUpgrade(settings, caps);
  if (upgrade) {
    try {
      await waitWithCancel(track.applyConstraints(upgrade), { timeoutMs: 2000, signal });
      settings = readSettings() || settings;
    } catch { /* 驱动不支持/超时：保留原分辨率 */ }
  }
  if (signal?.aborted) return;

  /* 2. 连续自动对焦（能力表缺失也尝试；明确无 continuous 则跳过） */
  const modes = Array.isArray(caps?.focusMode) ? caps.focusMode : null;
  const mayContinuous = !modes || modes.includes('continuous');
  if (mayContinuous && settings?.focusMode !== 'continuous') {
    const attempts = [
      { advanced: [{ focusMode: 'continuous' }] },
      { focusMode: 'continuous' },
    ];
    for (const constraints of attempts) {
      if (signal?.aborted) return;
      try {
        await waitWithCancel(track.applyConstraints(constraints), { timeoutMs: 2000, signal });
        break;
      } catch { /* 尝试下一种写法；都失败则静默保留原对焦行为 */ }
    }
  }
}

/**
 * 读取可用的视频输入设备（有界等待，枚举失败/超时返回空数组）。
 * 权限授予前 label 为空，授权后 Android WebView 通常返回 `camera2 0, facing back` 等。
 */
async function listVideoInputs(signal) {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
  if (typeof md?.enumerateDevices !== 'function') return [];
  try {
    const devices = await waitWithCancel(md.enumerateDevices(), { timeoutMs: 3000, signal });
    return Array.isArray(devices) ? devices : [];
  } catch {
    return [];
  }
}

/**
 * 若首轮流落到广角/微距等定焦副摄，停掉它并切回后置主摄；
 * 切换失败/超时则恢复默认后置流，不让用户停在无画面状态。
 * 取消（AbortError）向上抛出，由调用方统一收口。
 */
async function preferMainCameraStream(stream, signal) {
  const track = stream?.getVideoTracks?.()?.[0] || null;
  if (!track) return stream;
  let current = { deviceId: '', label: typeof track.label === 'string' ? track.label : '' };
  try {
    if (typeof track.getSettings === 'function') {
      const s = track.getSettings() || {};
      current = { deviceId: String(s.deviceId || ''), label: current.label };
    }
  } catch { /* 只读 stub */ }
  const preferredId = pickMainRearCamera(await listVideoInputs(signal), current);
  if (!preferredId) return stream;
  if (signal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }

  stopStreamTracks(stream);
  try {
    return await requestCameraStream({ ...CAMERA_CONSTRAINTS, deviceId: { exact: preferredId } }, signal);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    /* 主摄被占用/切换失败：恢复默认后置流（仍带 ideal 约束，不设硬上限） */
    return requestCameraStream(CAMERA_CONSTRAINTS, signal);
  }
}

/**
 * 有界等待：`timeoutMs` 到点或 `signal` 中止时立即 reject（Error.name 为
 * `TimeoutError` / `AbortError`），绝不让 `getUserMedia` 或 `video.play()` 永久 pending。
 * 原 promise 迟到结果由调用方另挂 `.then` 回收（例如迟到的 MediaStream 必须停轨道）。
 */
function waitWithCancel(promise, { timeoutMs = 0, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* 已解绑 */ }
      }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    onAbort = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      finish(reject, err);
    };
    if (signal?.aborted) { onAbort(); return; }
    if (signal) {
      try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* 不支持 */ }
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        finish(reject, err);
      }, timeoutMs);
    }
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (err) => finish(reject, err),
    );
  });
}

/**
 * 请求摄像头流：有界等待 + 取消 + 迟到流回收。
 *
 * `getUserMedia` 在权限弹窗挂起、用户切后台或超时后仍可能在稍后 resolve；
 * 若不再理它，摄像头指示灯会一直亮着且轨道泄漏。这里超时/取消后仍挂一次
 * 回收尾，迟到的 MediaStream 立即 stop 掉全部轨道。
 */
async function requestCameraStream(constraints, signal) {
  let settled = false;
  const pending = navigator.mediaDevices.getUserMedia({ video: constraints });
  pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    return await waitWithCancel(pending, { timeoutMs: CAMERA_START_TIMEOUT_MS, signal });
  } catch (err) {
    if (!settled) {
      pending.then((lateStream) => {
        stopStreamTracks(lateStream);
      }, () => {});
    }
    throw err;
  }
}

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
      await waitWithCancel(ready(), { timeoutMs: DECODER_READY_TIMEOUT_MS, signal });
    } catch (err) {
      if (err?.name === 'AbortError') return () => {};
      if (err?.name === 'TimeoutError') {
        onError?.(t('qr.cameraTimeout'), { reason: 'decoder', detail: 'decoder ready timeout' });
        return () => {};
      }
      onError?.(err?.message || t('qr.unavailable'), { reason: 'decoder', detail: String(err?.message || '') });
      return () => {};
    }
    if (signal?.aborted) return () => {};
  }
  let stream = null;
  try {
    /* 先用 1080p ideal 的主摄友好约束；个别机型不认约束（OverconstrainedError）时退回仅 facingMode，
       不让用户落进“永远开不了相机”的死路。迟到流由 requestCameraStream 统一回收。 */
    stream = await requestCameraStream(CAMERA_CONSTRAINTS, signal);
  } catch (err) {
    if (err?.name === 'AbortError') return () => {};
    if (err?.name === 'TimeoutError') {
      onError?.(t('qr.cameraTimeout'), { reason: 'busy', detail: 'camera start timeout' });
      return () => {};
    }
    if (err?.name === 'OverconstrainedError') {
      try {
        stream = await requestCameraStream({ facingMode: 'environment' }, signal);
      } catch (retryErr) {
        if (retryErr?.name === 'AbortError') return () => {};
        if (retryErr?.name === 'TimeoutError') {
          onError?.(t('qr.cameraTimeout'), { reason: 'busy', detail: 'camera start timeout' });
          return () => {};
        }
        const retryInfo = classifyCameraError(retryErr);
        onError?.(t('qr.cameraFailed', { msg: retryInfo.detail || t('qr.permissionDenied') }), retryInfo);
        return () => {};
      }
    } else {
      const info = classifyCameraError(err);
      onError?.(t('qr.cameraFailed', { msg: info.detail || t('qr.permissionDenied') }), info);
      return () => {};
    }
  }

  if (signal?.aborted) {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    return () => {};
  }

  /* 多摄手机（华为/小米/三星等）：WebView 可能默认打开广角/微距定焦副摄导致画面发糊。
     权限授予后按设备 label 识别并切回后置主摄；失败恢复默认流，不中断扫码。 */
  try {
    stream = await preferMainCameraStream(stream, signal);
  } catch (err) {
    stopStreamTracks(stream);
    if (signal?.aborted || err?.name === 'AbortError') return () => {};
    if (err?.name === 'TimeoutError') {
      onError?.(t('qr.cameraTimeout'), { reason: 'busy', detail: 'camera start timeout' });
      return () => {};
    }
    const info = classifyCameraError(err);
    onError?.(t('qr.cameraFailed', { msg: info.detail || t('qr.permissionDenied') }), info);
    return () => {};
  }
  if (signal?.aborted) {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    return () => {};
  }

  /* 轨道级清晰度调优（在挂流/播放之前）：低分辨率流向上协商到 1080p 级别、
     已是高分辨率的流不降采样；并按能力/乐观兜底开启 continuous 连续自动对焦。 */
  await tuneStreamTracks(stream, signal);
  if (signal?.aborted) {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    return () => {};
  }

  /* playsinline/muted 是自动播放与 iOS 内联播放的前提；模板已有属性，这里再兜一次。 */
  try { video.muted = true; } catch { /* 只读 stub */ }
  try { if (video.setAttribute) video.setAttribute('playsinline', ''); } catch { /* 只读 stub */ }
  video.srcObject = stream;
  /* 播放失败必须如实上报并释放轨道：此前写成 `catch(() => {})` 完全吞错，
     用户看到的是纯黑取景框 + 摄像头指示灯亮着、永远不识别也没有任何原因提示。
     `NotAllowedError`（自动播放策略）与 `NotReadableError`（设备被占用）在这里都会出现。
     `play()` 本身可能永久 pending（驱动挂起/隐藏元素）：必须加有界等待。 */
  try {
    await waitWithCancel(video.play(), { timeoutMs: CAMERA_PLAY_TIMEOUT_MS, signal });
  } catch (err) {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    try { video.pause(); } catch { /* 未播放 */ }
    if (err?.name === 'AbortError') return () => {};
    const info = err?.name === 'TimeoutError'
      ? { reason: 'busy', detail: 'play timeout' }
      : classifyCameraError(err);
    /* 自动播放被拒：归类为 busy（设备/页面策略占用），提示用户点一下页面或换兜底通道。 */
    const reason = info.reason === 'unknown' ? 'busy' : info.reason;
    const message = err?.name === 'TimeoutError' ? t('qr.cameraTimeout') : t('qr.cameraFailed', { msg: info.detail || t('qr.permissionDenied') });
    onError?.(message, { reason, detail: info.detail });
    return () => {};
  }

  if (signal?.aborted) {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 只读 stub */ }
    try { video.pause(); } catch { /* 未播放 */ }
    return () => {};
  }

  let stopped = false;
  let raf = 0;
  const trackedVideoTracks = typeof stream?.getVideoTracks === 'function'
    ? stream.getVideoTracks()
    : (typeof stream?.getTracks === 'function' ? stream.getTracks() : []);
  const handleTrackEnded = () => {
    if (stopped) return;
    stop();
    onError?.(t('qr.cameraFailed', { msg: 'camera track ended' }), {
      reason: 'busy',
      detail: 'camera track ended',
    });
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { if (raf) cancelAnimationFrame(raf); } catch { /* 不支持 */ }
    raf = 0;
    for (const track of trackedVideoTracks) {
      try { track?.removeEventListener?.('ended', handleTrackEnded); } catch { /* 已解绑 */ }
    }
    /* 解绑 abort 监听：不摘掉的话，同一个 controller 被复用时会越积越多，
       每次 abort 都触发一串已废弃的 stop（闭包里还提着已停止的流）。 */
    if (signal) {
      try { signal.removeEventListener('abort', stop); } catch { /* 已解绑 */ }
    }
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* 已失效 */ }
    try { video.pause(); } catch { /* 未播放 */ }
  };

  for (const track of trackedVideoTracks) {
    try { track?.addEventListener?.('ended', handleTrackEnded, { once: true }); } catch { /* 不支持 */ }
  }

  if (signal) {
    signal.addEventListener('abort', stop, { once: true });
  }

  /**
   * 把当前帧绘到降采样画布，供原生检测与 jsQR 共用。
   *
   * 此前原生 BarcodeDetector 直接吃原始 `video`（手机后置 4032×3024 甚至 8K），
   * 原生检测虽在 GPU，但 Chromium 仍需为整帧分配位图；高分辨率机型在打开摄像头瞬间
   * 内存/显存暴涨，正是用户实测“打开就闪退”的另一条路径。
   * 这里改为统一按 FRAME_MAX_SIDE 等比缩放后再交给两个引擎：二维码识别不受影响，
   * 峰值内存从 ~50MB/帧降到 ~1.6MB/帧，且复用同一画布，只在 jsQR 兜底时按需读回像素。
   */
  let frameCtx = null;
  let frameIndex = 0;
  const drawFrame = (preferCenterCrop = false) => {
    if (!canvas) return null;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    const minSide = Math.min(width, height);
    /* 纯 jsQR 模式（无原生 BarcodeDetector）启用「偶帧全画幅 + 奇帧中心 1:1 裁切」：
       两者统一锁在同一张 FRAME_MAX_SIDE×FRAME_MAX_SIDE 画布上，避免逐帧改 canvas 尺寸
       触发缓冲区重分配；全画幅按比例居中绘制、四周留黑边，中心裁切直接铺满整张画布。
       原生检测模式不裁切，沿用等比 fit 尺寸（同一视频尺寸下恒定，不抖动）。 */
    const dualMode = !nativeDetector && minSide > FRAME_MAX_SIDE;
    const useCrop = preferCenterCrop && dualMode;
    const fit = dualMode
      ? { width: FRAME_MAX_SIDE, height: FRAME_MAX_SIDE }
      : fitImageSize(width, height, FRAME_MAX_SIDE);
    if (!fit.width || !fit.height) return null;
    if (canvas.width !== fit.width || canvas.height !== fit.height) {
      canvas.width = fit.width;
      canvas.height = fit.height;
      frameCtx = null;
    }
    if (!frameCtx) {
      frameCtx = canvas.getContext('2d', { willReadFrequently: true });
      if (!frameCtx) return null;
    }
    try {
      if (useCrop) {
        /* 中心 1:1 裁切：对应取景框区域，为 Android WebView (纯 jsQR) 识别高密度取件码保留原始锐度。 */
        const sx = Math.floor((width - FRAME_MAX_SIDE) / 2);
        const sy = Math.floor((height - FRAME_MAX_SIDE) / 2);
        frameCtx.drawImage(video, sx, sy, FRAME_MAX_SIDE, FRAME_MAX_SIDE, 0, 0, fit.width, fit.height);
      } else if (dualMode) {
        /* 全画幅等比缩放到方形画布内居中：保留完整取景，不改变画布尺寸/不引入形变。 */
        const scale = Math.min(FRAME_MAX_SIDE / width, FRAME_MAX_SIDE / height);
        const dw = Math.max(1, Math.round(width * scale));
        const dh = Math.max(1, Math.round(height * scale));
        const dx = Math.floor((FRAME_MAX_SIDE - dw) / 2);
        const dy = Math.floor((FRAME_MAX_SIDE - dh) / 2);
        if (typeof frameCtx.clearRect === 'function') {
          frameCtx.clearRect(0, 0, FRAME_MAX_SIDE, FRAME_MAX_SIDE);
        }
        frameCtx.drawImage(video, dx, dy, dw, dh);
      } else {
        frameCtx.drawImage(video, 0, 0, fit.width, fit.height);
      }
      return { width: fit.width, height: fit.height };
    } catch {
      return null;
    }
  };

  /** 只在原生未命中且 jsQR 就绪时才读回像素；返回的 ImageData 随本轮解码结束即可回收。 */
  const readFrameImageData = (fit) => {
    if (!frameCtx || !fit) return null;
    try {
      return frameCtx.getImageData(0, 0, fit.width, fit.height);
    } catch {
      /* 画布被宿主策略污染 / 上下文丢失：本帧判失败，交给下一帧 */
      return null;
    }
  };

  /** 原生引擎优先吃降采样画布；没有画布时退回 raw video（保留单帧失败降级）。 */
  const tryNativeFrame = async (source) => {
    if (!nativeDetector) return '';
    try {
      return firstResultText(await nativeDetector.detect(source));
    } catch {
      /* 单帧失败不致命：下一帧再试，必要时交给 jsQR */
      return '';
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
    /* 移动端来电/锁屏/被其他应用抢占摄像头时，track 会变为 ended 但 video.readyState
       仍停在冻结帧 ≥ 2；不主动检测就会在死帧上无限空转而不切回拍照兜底。 */
    if (trackedVideoTracks.length > 0 && trackedVideoTracks.every((tr) => tr?.readyState === 'ended')) {
      handleTrackEnded();
      return;
    }
    /* 在途检测自己负责续帧：这里直接返回，不再叠第二条 rAF 链。 */
    if (ticking) return;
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
        /* 偶帧全画幅缩放（覆盖取景任意位置），奇帧在纯 jsQR 模式下做 1:1 中心裁切（高密码更锐利）。 */
        const preferCenterCrop = !nativeDetector && (frameIndex % 2 === 1);
        frameIndex += 1;
        const fit = drawFrame(preferCenterCrop);
        if (nativeDetector) {
          raw = await tryNativeFrame(fit && canvas ? canvas : video);
        }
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
        if (!raw && typeof window.jsQR === 'function' && fit) {
          const imageData = readFrameImageData(fit);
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
