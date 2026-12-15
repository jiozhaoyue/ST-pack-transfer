/**
 * 局域网扫码状态机控制器
 *
 * ## 为什么要有这个文件（2026-12-05 线上断点）
 *
 * 旧实现把扫码逻辑摊在 `workbench-view.js` 里：`getUserMedia` 一失败就
 * `onError → finishLanScan()`，**扫码层被直接摘掉**。手机经 `http://192.168.x.x`
 * 访问时浏览器禁用摄像头（非安全上下文），用户看到的现象就是「进了二维码却不是
 * 摄像头」「连码都不让我扫」——没有原因、没有兜底、没有下一步。
 *
 * 本控制器把这条链路改成显式状态机，并钉死一条不变量：
 *
 *   **相机失败不关层。** 一律切 `fallback` 态，把原因说清楚，同时激活
 *   「系统相机拍照 / 相册选图识别」离线兜底通道——那条路不吃 `isSecureContext`。
 *
 * ## 状态
 *
 * ```
 * idle ──start()──▶ starting ──┬─▶ camera ──hit──▶ hit
 *                              ├─▶ fallback ──picture──▶ hit
 *                              └─▶ error（仅解码库彻底不可用）
 *       任意态 ──cancel()/stop()──▶ idle
 * ```
 *
 * - `idle`     未开始，或已清理干净
 * - `starting` 正在申请权限 / 加载解码引擎
 * - `camera`   实时取景中
 * - `fallback` 相机不可用，但通道仍然打开，等用户拍照或选图
 * - `hit`      命中本工具码，等待调用方接走
 * - `error`    没有可用解码引擎（图片也解不了）——仍然保留界面与文案
 *
 * ## 边界
 *
 * 本文件不碰 i18n 文案表、不吞异常、不写宿主 DOM；所有可读文案由 `t()` 取，
 * 所有元素由调用方以 `els` 传入，测试里可以全用桩。
 */

import { qr } from './qr.js';
import { t } from '../i18n/index.js';

/** 状态枚举（对外暴露，测试与视图共用同一份常量）。 */
export const SCAN_STATES = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  CAMERA: 'camera',
  FALLBACK: 'fallback',
  HIT: 'hit',
  ERROR: 'error',
});

/** 相机失败原因 → i18n key（原因由 `qr.classifyCameraError` / `qr.cameraSupported` 给出）。 */
const FALLBACK_REASON_KEYS = Object.freeze({
  insecure: 'qr.fallbackInsecure',
  permission: 'qr.fallbackPermission',
  nocamera: 'qr.fallbackNoCamera',
  busy: 'qr.fallbackBusy',
  decoder: 'qr.fallbackDecoder',
  nocanvas: 'qr.fallbackDecoder',
  unknown: 'qr.fallbackUnknown',
});

/** 相机不可用时取对应的兜底说明 key；未知原因收敛到通用说明。 */
function reasonKey(reason) {
  return FALLBACK_REASON_KEYS[reason] || FALLBACK_REASON_KEYS.unknown;
}

/**
 * 本控制器消费的全部 i18n key（机器可读清单）。
 *
 * 供 `ds-view-wiring` 与守卫直接比对：新增文案必须先在此登记，
 * 再由 locale 侧补齐中英双份，避免出现「代码里有、界面显示 key 原文」的静默缺词。
 */
export const SCAN_I18N_KEYS = Object.freeze([
  'qr.scanIdle',
  'qr.scanHit',
  'qr.scanOther',
  'qr.scanStarting',
  'qr.scanFallbackIdle',
  'qr.fallbackInsecure',
  'qr.fallbackPermission',
  'qr.fallbackNoCamera',
  'qr.fallbackBusy',
  'qr.fallbackDecoder',
  'qr.fallbackUnknown',
  'qr.imageNoCode',
  'qr.imageDecodeFailed',
  'qr.imageUnsupported',
  'qr.decodeUnavailable',
]);

/** 再次扫同一张图时的兜底入口所需 key（视图侧按钮文案由视图自行登记）。 */
export const SCAN_FALLBACK_ACTION_KEYS = Object.freeze([
  'qr.fallbackPick',
  'qr.fallbackHint',
]);

/**
 * 创建扫码控制器。
 *
 * @param {object} options
 * @param {object} [options.qrApi] 可注入的 qr 适配器（默认用 `./qr.js` 单例，测试可替身）
 * @param {object} [options.els] 元素映射：
 *   `{ video, canvas, root, status, error, fallback, pickBtn, fileInput }`
 * @param {(text: string, kind: string) => void} [options.onResult] 命中本工具码后的回调
 * @param {(state: string, detail: object) => void} [options.onChange] 状态变化通知
 * @param {(text: string) => boolean} [options.isOurCode] 覆盖判定函数（默认 `qrApi.isOurCode`）
 * @returns {object} 控制器
 */
export function createLanScanController(options = {}) {
  const api = options.qrApi || qr;
  const els = { ...(options.els || {}) };
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const onResult = typeof options.onResult === 'function' ? options.onResult : null;
  const isOurCode = typeof options.isOurCode === 'function'
    ? options.isOurCode
    : (text) => (typeof api.isOurCode === 'function' ? api.isOurCode(text) : false);

  let state = SCAN_STATES.IDLE;
  let scanKind = null;      // 'peer' | 'offer' | 'answer'，回调方据此分流
  let abortCtrl = null;
  let stopScan = null;      // qr.scan 返回的停止函数
  let token = 0;            // 每次开始/停止自增；迟到的异步回调据此作废
  let hitText = '';
  let hitWaiters = [];
  let sessionHit = false;   // 本次 start 是否已经结算过命中（防 onDetect + onResult 双触发）

  /* ── 元素写入（全部判空：控制器可在半挂载/测试桩下运行） ── */

  function setHidden(el, hidden) {
    if (el) el.hidden = !!hidden;
  }

  function setText(el, text) {
    if (el) el.textContent = text;
  }

  let lastStatusKey = '';
  function setStatus(nextState, message) {
    const el = els.status;
    if (!el) return;
    const text = message || '';
    const key = `${nextState}|${text}`;
    /* 实时循环里非本工具码每帧都会回调 onDetect；文案未变时不重复写 DOM。 */
    if (key === lastStatusKey) return;
    lastStatusKey = key;
    el.dataset.state = nextState;
    el.textContent = text;
  }

  /** 相机流与循环的硬清理：媒体轨道必须 stop，否则手机上摄像头指示灯常亮。 */
  function releaseCamera() {
    if (stopScan) {
      try { stopScan(); } catch { /* 已停止 */ }
      stopScan = null;
    }
    const video = els.video;
    if (video) {
      try {
        const stream = video.srcObject;
        if (stream && typeof stream.getTracks === 'function') {
          stream.getTracks().forEach((track) => { try { track.stop(); } catch { /* 已停止 */ } });
        }
      } catch { /* 宿主元素已失效 */ }
      try { video.srcObject = null; } catch { /* 只读 stub */ }
      try { video.pause(); } catch { /* 未播放 */ }
    }
  }

  function releaseAbort() {
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch { /* 已中止 */ }
      abortCtrl = null;
    }
  }

  /** 统一出口：切状态并通知，视图只做被动投影。 */
  function emit(nextState, detail = {}) {
    state = nextState;
    if (onChange) {
      try { onChange(nextState, detail); } catch { /* 视图回调异常不能带崩扫码 */ }
    }
  }

  /** 兜底通道：打开扫码层、显示原因、激活拍照/选图按钮。**不关层**。 */
  function enterFallback(reason) {
    setHidden(els.root, false);
    /* 相机不可用：黑底 `<video>` 必须让位，否则 100% 覆盖层把错误原因与兜底按钮压成黑底。
       轨道先停，避免「界面已不用相机、摄像头指示灯还亮着」。 */
    releaseCamera();
    setHidden(els.video, true);
    setHidden(els.fallback, false);
    setHidden(els.pickBtn, false);
    /* 必须同时取消 error 自身的隐藏：只写文本不改 hidden，用户看不到任何原因。 */
    setHidden(els.error, false);
    setText(els.error, t(reasonKey(reason)));
    setStatus(SCAN_STATES.FALLBACK, t('qr.scanFallbackIdle'));
    emit(SCAN_STATES.FALLBACK, { reason, key: reasonKey(reason) });
  }

  function enterError(reason, message) {
    setHidden(els.root, false);
    releaseCamera();
    setHidden(els.video, true);
    setHidden(els.fallback, true);
    /* 没有解码引擎是「无路可走」：操作指引保留在 status，技术原因单独一行写进 error，
       两者都可见，不能互相覆盖。error 自身的 hidden 必须显式解除。 */
    setHidden(els.error, false);
    setText(els.error, message || t(reasonKey(reason)));
    setStatus(SCAN_STATES.ERROR, t('qr.scanFallbackIdle'));
    emit(SCAN_STATES.ERROR, { reason, message });
  }

  /** 归一化码文本（去空白/零宽字符）：下游 `decodePickupCode` 按精确格式解析。 */
  function normalize(text) {
    if (typeof api.normalizeCodeText === 'function') return api.normalizeCodeText(text);
    return String(text || '').trim();
  }

  function settleHit(text) {
    if (sessionHit) return;
    sessionHit = true;
    /* 图片识别常带换行/零宽字符，必须先归一化；取件码解析不容忍这些。 */
    hitText = normalize(text);
    setStatus(SCAN_STATES.HIT, t('qr.scanHit'));
    setHidden(els.error, true);
    releaseCamera();
    releaseAbort();
    emit(SCAN_STATES.HIT, { text: hitText, kind: scanKind });
    if (onResult) {
      try { onResult(hitText, scanKind); } catch { /* 回调异常不影响状态已落定 */ }
    }
    const waiters = hitWaiters;
    hitWaiters = [];
    waiters.forEach((resolve) => { try { resolve(hitText); } catch { /* noop */ } });
  }

  /* ── 图片兜底通道 ── */

  /**
   * 解一张用户提供的图片（系统相机刚拍的，或相册里的二维码截图）。
   *
   * 命中本工具码 → `hit`；解出别的码 → 留在 `fallback` 并提示「不是本工具码」；
   * 完全解不出 → 留在 `fallback` 并提示「没识别到」。
   * **永不因为一次失败把层关掉**，用户可以马上重拍。
   */
  async function handleImageFile(file) {
    const myToken = token;
    if (typeof api.decodeImageFile !== 'function') {
      enterError('decoder', t('qr.decodeUnavailable'));
      return null;
    }
    let raw = null;
    try {
      raw = await api.decodeImageFile(file);
    } catch (err) {
      if (myToken !== token) return null;
      /* 读图失败同样留在 fallback：用户可以直接再选一张。 */
      setHidden(els.root, false);
      setHidden(els.video, true);
      setHidden(els.fallback, false);
      setHidden(els.pickBtn, false);
      /* 与 enterFallback 同一条不变量：写文案必须同时解除 hidden，否则用户看不到原因。 */
      setHidden(els.error, false);
      setText(els.error, t('qr.imageDecodeFailed'));
      setStatus(SCAN_STATES.FALLBACK, t('qr.scanFallbackIdle'));
      emit(SCAN_STATES.FALLBACK, { reason: 'image', message: String(err?.message || '') });
      return null;
    }
    if (myToken !== token) return null;

    if (raw && isOurCode(raw)) {
      settleHit(raw);
      return raw;
    }
    setHidden(els.root, false);
    setHidden(els.video, true);
    setHidden(els.fallback, false);
    setHidden(els.pickBtn, false);
    setHidden(els.error, false);
    if (raw) {
      setText(els.error, t('qr.scanOther'));
      setStatus(SCAN_STATES.FALLBACK, t('qr.scanFallbackIdle'));
      emit(SCAN_STATES.FALLBACK, { reason: 'other-code', text: String(raw) });
    } else {
      setText(els.error, t('qr.imageNoCode'));
      setStatus(SCAN_STATES.FALLBACK, t('qr.scanFallbackIdle'));
      emit(SCAN_STATES.FALLBACK, { reason: 'no-code' });
    }
    return null;
  }

  /* ── 摄像头通道 ── */

  /**
   * 开始扫码。
   *
   * @param {'peer'|'offer'|'answer'} [scanTarget] 命中后由 `onResult` 第二参数带回
   * @returns {Promise<string>} 推进后的状态
   */
  async function start(scanTarget = 'peer') {
    stop();
    scanKind = scanTarget;
    hitText = '';
    sessionHit = false;
    const myToken = token;

    setHidden(els.root, false);
    setHidden(els.error, true);
    setHidden(els.fallback, true);
    /* 开局就让 `<video>` 处于布局可见态：移动端浏览器对 display:none 的视频可能拒绝
       启动解码（videoWidth 恒 0、play() 挂起），等挂流后再显示反而容易触发超时。
       黑底由 `.scan-overlay` 自身 background 兜住，出错/兜底路径 enterFallback 会立即隐藏 video。 */
    setHidden(els.video, false);
    setText(els.error, '');
    setStatus(SCAN_STATES.STARTING, t('qr.scanStarting'));
    emit(SCAN_STATES.STARTING, { kind: scanTarget });

    /* 非安全上下文是**预期路径**而非异常：直接走兜底，连 getUserMedia 都不试。 */
    const cameraOk = typeof api.cameraSupported === 'function' ? api.cameraSupported() : true;
    if (!cameraOk) {
      const insecure = typeof window !== 'undefined' && window.isSecureContext === false;
      enterFallback(insecure ? 'insecure' : 'nocamera');
      return state;
    }

    if (typeof api.scan !== 'function') {
      enterFallback('decoder');
      return state;
    }

    abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;

    try {
      const stopper = await api.scan({
        video: els.video,
        canvas: els.canvas,
        signal: abortCtrl ? abortCtrl.signal : undefined,
        onDetect: (raw) => {
          if (myToken !== token) return false;
          if (!isOurCode(raw)) {
            setStatus(SCAN_STATES.CAMERA, t('qr.scanOther'));
            return false;
          }
          /* 命中即走统一 settleHit，不再延迟定时器，也不重复触发。 */
          settleHit(raw);
          return true;
        },
        onResult: (raw) => {
          if (myToken !== token) return;
          settleHit(raw);
        },
        onError: (message, info) => {
          if (myToken !== token) return;
          /* 关键不变量：相机错误一律落 fallback，绝不关门。 */
          enterFallback(info?.reason || 'unknown');
          if (message) setText(els.error, message);
        },
      });

      if (myToken !== token) {
        try { stopper?.(); } catch { /* 已停止 */ }
        return state;
      }
      stopScan = stopper || null;
      /* 同步命中：`qr.scan` 在 await 期间就调了 onDetect→settleHit，此时 STREAM 才刚返回。
         必须补一次清理，否则摄像头指示灯会一直亮着。 */
      if (state === SCAN_STATES.HIT) {
        releaseCamera();
        return state;
      }
      /* `qr.scan` 成功返回即代表取景流已挂上（它 await 了 play）：此刻才显示 video。 */
      if (state === SCAN_STATES.STARTING) {
        setHidden(els.video, false);
        setStatus(SCAN_STATES.CAMERA, t('qr.scanIdle'));
        emit(SCAN_STATES.CAMERA, { kind: scanTarget });
      }
    } catch (err) {
      if (myToken !== token) return state;
      enterFallback('unknown');
      setText(els.error, err?.message || t(reasonKey('unknown')));
    }
    return state;
  }

  /** 打开实时取景成功后由外部事件确认进入 camera 态；重复调用无副作用。 */
  function markCameraLive() {
    if (state !== SCAN_STATES.STARTING) return state;
    setStatus(SCAN_STATES.CAMERA, t('qr.scanIdle'));
    emit(SCAN_STATES.CAMERA, { kind: scanKind });
    return state;
  }

  /** 选择图片按钮 → 打开文件选择器（`capture` 属性让手机直接起系统相机）。 */
  function pickImage() {
    const input = els.fileInput;
    if (!input) return false;
    try { input.click(); } catch { return false; }
    return true;
  }

  /** 文件输入变化后的入口：解图 → 命中或继续留在 fallback。 */
  async function acceptFile(file) {
    const result = await handleImageFile(file);
    /* 允许同一张图再次选择（移动端不重置 value 时 change 不再触发）。 */
    if (els.fileInput) {
      try { els.fileInput.value = ''; } catch { /* 只读 stub */ }
    }
    return result;
  }

  /** 停止扫码并复位到 idle；清理媒体流、循环、AbortController。幂等。 */
  function stop() {
    token += 1;
    const from = state;
    releaseAbort();
    releaseCamera();
    setHidden(els.video, true);
    scanKind = null;
    if (from !== SCAN_STATES.IDLE) {
      setStatus(SCAN_STATES.IDLE, t('qr.scanIdle'));
      setHidden(els.fallback, true);
      setHidden(els.error, true);
      setText(els.error, '');
      emit(SCAN_STATES.IDLE, { from });
    }
    return state;
  }

  /** 等待命中（调用方可用 `await controller.start(); const code = await controller.waitHit();`）。 */
  function waitHit() {
    if (state === SCAN_STATES.HIT) return Promise.resolve(hitText);
    return new Promise((resolve) => { hitWaiters.push(resolve); });
  }

  function getState() {
    return state;
  }

  function getKind() {
    return scanKind;
  }

  function isOpen() {
    return state === SCAN_STATES.STARTING
      || state === SCAN_STATES.CAMERA
      || state === SCAN_STATES.FALLBACK
      || state === SCAN_STATES.HIT
      || state === SCAN_STATES.ERROR;
  }

  /** 在控制器生命周期内更新元素引用（视图重渲染后重新接线用）。 */
  function bind(nextEls = {}) {
    Object.assign(els, nextEls || {});
    return controller;
  }

  const controller = {
    start,
    stop,
    cancel: stop,
    pickImage,
    acceptFile,
    markCameraLive,
    waitHit,
    getState,
    getKind,
    isOpen,
    bind,
    states: SCAN_STATES,
  };
  return controller;
}

export const lanScan = { createLanScanController, SCAN_STATES };
