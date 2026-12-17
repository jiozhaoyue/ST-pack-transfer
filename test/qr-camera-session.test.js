/**
 * 摄像头扫码会话回归测试（2026-12-15）
 *
 * 覆盖用户实测缺陷「打开摄像头浏览器就闪退」及相关会话生命周期：
 *  1. `getUserMedia` / `video.play()` 必须是有界等待，永久 pending 不能把界面卡死在 starting；
 *  2. 取消/超时后迟到的媒体流必须停掉全部轨道，不能留下常亮摄像头指示灯；
 *  3. 高分辨率流（4032×3024）在进入解码前必须降到 FRAME_MAX_SIDE 以内；
 *  4. 命中时 `onDetect` 接受后只调用一次 `onResult`，并释放流与画布循环；
 *  5. playsinline/muted 与轨道级 applyConstraints 降分辨率在挂流前落实。
 *
 * 设备/浏览器像素行为由 `tooling/scan-camera-cdp-check.cjs` 的无头 Chromium 假摄像头验证，
 * 本文件只用桩精确验证纯会话逻辑，不声称验证真实摄像头。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { scan, FRAME_MAX_SIDE, CAMERA_START_TIMEOUT_MS, CAMERA_PLAY_TIMEOUT_MS, CAMERA_TARGET_LONG_SIDE, pickMainRearCamera, buildResolutionUpgrade } from '../src/ui/qr.js';
import { nativeDecodeReady, isUnsafeNativeBarcodeEnv } from '../src/ui/qr.js';
import { installMinimalDom, makeElement } from './helpers/minimal-dom.js';
import { localeOf } from '../src/i18n/index.js';

const CODE = 'SZC1.z.hbGVsbG8td29ybGQ';

function makeVideo(overrides = {}) {
  const video = makeElement('video');
  video.readyState = 4;
  video.videoWidth = 4032;
  video.videoHeight = 3024;
  video.play = vi.fn(async () => {});
  video.pause = vi.fn();
  return Object.assign(video, overrides);
}

function makeCanvas() {
  const canvas = makeElement('canvas');
  const ctx = {
    drawImage: vi.fn(),
    clearRect: vi.fn(),
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: vi.fn((x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })),
  };
  canvas.getContext = vi.fn(() => ctx);
  canvas.__ctx = ctx;
  return canvas;
}

function makeStream() {
  const track = {
    kind: 'video',
    stop: vi.fn(),
    applyConstraints: vi.fn(async () => {}),
  };
  return { stream: { getTracks: () => [track], getVideoTracks: () => [track] }, track };
}

let uninstall = null;
let originalNavigator;
let originalRaf;
let originalCancelRaf;

/** 等若干微任务/定时器滴答，让 rAF 桩推进一帧。 */
async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  uninstall = installMinimalDom();
  originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  originalRaf = globalThis.requestAnimationFrame;
  originalCancelRaf = globalThis.cancelAnimationFrame;
  /* scan 用裸全局 rAF：测试里同步驱动，保证每帧可确定。 */
  globalThis.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => cb(Date.now()), 0);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  /* 默认提供可注入的媒体设备桩；各用例覆盖。 */
  const { stream } = makeStream();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      language: 'zh-CN',
      mediaDevices: { getUserMedia: vi.fn(async () => stream) },
    },
  });
  /* 让 ready() 立即完成：预置 window.jsQR，验证走 jsQR 兜底路径。 */
  globalThis.window.jsQR = vi.fn(() => ({ data: CODE }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (uninstall) uninstall();
  uninstall = null;
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancelRaf;
});

describe('摄像头取流与播放的有界等待', () => {
  it('getUserMedia 永久 pending 时按超时上报 busy，并走可读文案', async () => {
    vi.useFakeTimers();
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise(() => {}));
    const video = makeVideo();
    const canvas = makeCanvas();
    const onError = vi.fn();
    const pending = scan({ video, canvas, onError });

    await vi.advanceTimersByTimeAsync(CAMERA_START_TIMEOUT_MS + 10);
    const stopper = await pending;

    expect(typeof stopper).toBe('function');
    expect(onError).toHaveBeenCalledTimes(1);
    const [message, info] = onError.mock.calls[0];
    expect(info).toMatchObject({ reason: 'busy' });
    expect(message).toBe(localeOf('zh-CN')['qr.cameraTimeout']);
    expect(video.srcObject).toBeFalsy();
  });

  it('video.play() 永久 pending 时按超时上报并释放轨道', async () => {
    vi.useFakeTimers();
    const { stream, track } = makeStream();
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ play: vi.fn(() => new Promise(() => {})) });
    const canvas = makeCanvas();
    const onError = vi.fn();
    const pending = scan({ video, canvas, onError });

    await vi.advanceTimersByTimeAsync(CAMERA_START_TIMEOUT_MS + 10);
    /* 取流已 resolve（微任务队列），继续推进到 play 超时。 */
    await vi.advanceTimersByTimeAsync(CAMERA_PLAY_TIMEOUT_MS + 10);
    const stopper = await pending;

    expect(typeof stopper).toBe('function');
    expect(onError).toHaveBeenCalled();
    const [, info] = onError.mock.calls[0];
    expect(info.reason).toBe('busy');
    expect(track.stop).toHaveBeenCalled();
    expect(video.srcObject).toBeNull();
  });

  it('取流期间取消：返回空停止函数，且迟到的流轨道被立即停掉', async () => {
    let resolveStream = null;
    const { stream, track } = makeStream();
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(
      () => new Promise((resolve) => { resolveStream = resolve; }),
    );
    const abort = new AbortController();
    const video = makeVideo();
    const canvas = makeCanvas();
    const onError = vi.fn();
    const pending = scan({ video, canvas, onError, signal: abort.signal });

    await flush();
    abort.abort();
    const stopper = await pending;
    expect(typeof stopper).toBe('function');
    expect(onError).not.toHaveBeenCalled();

    /* 迟到的流 resolve：必须被回收，不能留活轨道。 */
    resolveStream(stream);
    await flush();
    expect(track.stop).toHaveBeenCalled();
    expect(video.srcObject).toBeFalsy();
  });

  it('播放失败如实上报并释放轨道、清空 srcObject', async () => {
    const { stream, track } = makeStream();
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const playErr = new Error('NotAllowedError');
    playErr.name = 'NotAllowedError';
    const video = makeVideo({ play: vi.fn(async () => { throw playErr; }) });
    const canvas = makeCanvas();
    const onError = vi.fn();

    const stopper = await scan({ video, canvas, onError });

    expect(typeof stopper).toBe('function');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1].reason).toBe('permission');
    expect(track.stop).toHaveBeenCalled();
    expect(video.srcObject).toBeNull();
  });
});

describe('高分辨率流降采样与命中闭环', () => {
  it('4032×3024 视频帧进入 jsQR 前降到 FRAME_MAX_SIDE，且只回调一次 onResult', async () => {
    const { stream, track } = makeStream();
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo();
    const canvas = makeCanvas();
    const onDetect = vi.fn(() => true);
    const onResult = vi.fn();
    const onError = vi.fn();

    const stopper = await scan({ video, canvas, onDetect, onResult, onError });
    await flush(8);

    expect(onError).not.toHaveBeenCalled();
    expect(onDetect).toHaveBeenCalledWith(CODE);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(CODE);

    /* 纯 jsQR 模式画布统一锁在 640×640；4032×3024 全画幅等比缩放到 640×480 居中留黑边。 */
    expect(Math.max(canvas.width, canvas.height)).toBeLessThanOrEqual(FRAME_MAX_SIDE);
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(640);
    expect(canvas.__ctx.drawImage).toHaveBeenCalledWith(video, 0, 80, 640, 480);
    expect(canvas.__ctx.getImageData).toHaveBeenCalledWith(0, 0, 640, 640);

    /* 不拦截 4K/8K、不做降采样：不得出现带 width/height 的分辨率约束；仅允许尝试连续对焦约束。 */
    expect(track.applyConstraints).not.toHaveBeenCalledWith(expect.objectContaining({ width: expect.anything() }));
    expect(track.applyConstraints).toHaveBeenCalledTimes(1);
    expect(track.applyConstraints).toHaveBeenCalledWith({ advanced: [{ focusMode: 'continuous' }] });
    const sent = globalThis.navigator.mediaDevices.getUserMedia.mock.calls[0][0];
    expect(sent.video.width).toEqual({ ideal: 1920 });
    expect(sent.video.height).toEqual({ ideal: 1080 });
    expect(track.stop).toHaveBeenCalled();
    expect(video.srcObject).toBeNull();
    expect(video.pause).toHaveBeenCalled();
    expect(video.muted).toBe(true);
    expect(typeof stopper).toBe('function');
  });

  it('非本工具码：onDetect 返回 false 时不调 onResult，扫描继续', async () => {
    const { stream } = makeStream();
    globalThis.window.jsQR = vi.fn(() => ({ data: 'https://example.com' }));
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo();
    const canvas = makeCanvas();
    const onDetect = vi.fn(() => false);
    const onResult = vi.fn();
    const onError = vi.fn();

    const stopper = await scan({ video, canvas, onDetect, onResult, onError });
    await flush(6);
    expect(onDetect).toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    stopper();
    await flush(2);
  });

  it('连续对焦 applyConstraints 拒绝时静默继续，仍能正常解码', async () => {
    const { stream, track } = makeStream();
    track.getSettings = vi.fn(() => ({ focusMode: 'manual' }));
    track.getCapabilities = vi.fn(() => ({ focusMode: ['manual', 'continuous'] }));
    track.applyConstraints = vi.fn(async () => { throw new Error('not supported'); });
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo();
    const canvas = makeCanvas();
    const onResult = vi.fn();
    const onError = vi.fn();

    await scan({ video, canvas, onResult, onError });
    await flush(8);
    expect(onError).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(track.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: 'continuous' }],
    });
    expect(track.stop).toHaveBeenCalled();
  });

  it('移动端摄像头轨道被系统抢占触发 ended 时停止空转并上报 busy 走兜底', async () => {
    const listeners = {};
    const { stream, track } = makeStream();
    track.readyState = 'live';
    track.addEventListener = vi.fn((ev, fn) => { listeners[ev] = fn; });
    track.removeEventListener = vi.fn((ev, fn) => { if (listeners[ev] === fn) delete listeners[ev]; });
    globalThis.window.jsQR = vi.fn(() => null);
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo();
    const canvas = makeCanvas();
    const onResult = vi.fn();
    const onError = vi.fn();

    await scan({ video, canvas, onResult, onError });
    expect(typeof listeners.ended).toBe('function');

    track.readyState = 'ended';
    listeners.ended();
    await flush(2);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toMatchObject({ reason: 'busy' });
    expect(track.stop).toHaveBeenCalled();
    expect(video.srcObject).toBeNull();
  });
});

describe('Android / WebView 原生 BarcodeDetector 闪退防护（2026-12-15 com.luker.app 崩溃根因）', () => {
  it('Android WebView 与 Android 机型必须禁用原生 BarcodeDetector，绝不触发 getSupportedFormats()', () => {
    expect(isUnsafeNativeBarcodeEnv(
      'Mozilla/5.0 (Linux; Android 16; RMX3708 Build/UKQ1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/151.0.7922.71 Mobile Safari/537.36',
    )).toBe(true);
    expect(isUnsafeNativeBarcodeEnv(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    )).toBe(true);
    expect(isUnsafeNativeBarcodeEnv(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    )).toBe(false);

    const origNav = globalThis.navigator;
    const origBD = globalThis.window?.BarcodeDetector;
    const getFormatsSpy = vi.fn(() => ['qr_code']);
    const ctorSpy = vi.fn(function FakeBD() {});
    ctorSpy.getSupportedFormats = getFormatsSpy;
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: 'Mozilla/5.0 (Linux; Android 16; RMX3708; wv) AppleWebKit/537.36 Chrome/151.0.0.0 Mobile Safari/537.36' },
      });
      globalThis.window.BarcodeDetector = ctorSpy;
      expect(nativeDecodeReady()).toBe(false);
      expect(getFormatsSpy).not.toHaveBeenCalled();
      expect(ctorSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      if (origBD === undefined) delete globalThis.window.BarcodeDetector;
      else globalThis.window.BarcodeDetector = origBD;
    }
  });

  it('纯 jsQR 偶帧全画幅 + 奇帧中心 1:1 裁切共用 640×640 画布，不逐帧重建尺寸', async () => {
    const { stream } = makeStream();
    let calls = 0;
    globalThis.window.jsQR = vi.fn(() => {
      calls += 1;
      return calls >= 2 ? { data: CODE } : null;
    });
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ videoWidth: 1080, videoHeight: 1920 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    const stopper = await scan({ video, canvas, onResult });
    await new Promise((resolve) => setTimeout(resolve, 110));
    await flush(6);

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(640);
    /* 偶帧：1080×1920 等比缩到 360×640 居中（dx=140）。 */
    expect(canvas.__ctx.drawImage).toHaveBeenCalledWith(video, 140, 0, 360, 640);
    /* 奇帧：中心 1:1 裁切（sx=220, sy=640）铺满 640×640 画布。 */
    expect(canvas.__ctx.drawImage).toHaveBeenCalledWith(video, 220, 640, 640, 640, 0, 0, 640, 640);
    expect(canvas.__ctx.getImageData).toHaveBeenCalledWith(0, 0, 640, 640);
    expect(typeof stopper).toBe('function');
  });

  it('竖屏 1080×1920 正常轨道不被二次降分辨率协商破坏，并按能力开启连续自动对焦', async () => {
    const { stream, track } = makeStream();
    track.getSettings = vi.fn(() => ({ width: 1080, height: 1920, frameRate: 30, focusMode: 'manual' }));
    track.getCapabilities = vi.fn(() => ({ focusMode: ['manual', 'single-shot', 'continuous'] }));
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ videoWidth: 1080, videoHeight: 1920 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    await scan({ video, canvas, onResult });
    await flush(6);

    expect(onResult).toHaveBeenCalledTimes(1);
    /* 1080×1920 正常流：不得发分辨率约束，只发 continuous 自动对焦约束。 */
    expect(track.applyConstraints).toHaveBeenCalledTimes(1);
    expect(track.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: 'continuous' }],
    });
  });

  it('竖屏 4K (2160×3840) 轨道不被硬拦截/降采样：约束无 max，不调用分辨率 applyConstraints', async () => {
    const { stream, track } = makeStream();
    track.getSettings = vi.fn(() => ({ width: 2160, height: 3840, frameRate: 30 }));
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ videoWidth: 1080, videoHeight: 1920 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    await scan({ video, canvas, onResult });
    await flush(6);

    expect(onResult).toHaveBeenCalledTimes(1);
    const constraints = globalThis.navigator.mediaDevices.getUserMedia.mock.calls[0][0].video;
    expect(constraints.width).toEqual({ ideal: 1920 });
    expect(constraints.height).toEqual({ ideal: 1080 });
    expect(constraints.frameRate).toEqual({ ideal: 30 });
    expect(track.applyConstraints).not.toHaveBeenCalledWith(expect.objectContaining({ width: expect.anything() }));
    expect(track.applyConstraints).toHaveBeenCalledTimes(1);
    expect(track.applyConstraints).toHaveBeenCalledWith({ advanced: [{ focusMode: 'continuous' }] });
    expect(track.stop).toHaveBeenCalled();
  });

  it('低分辨率 640×480 轨道向上协商到 1080p 级别（只带 ideal、不设 max）', async () => {
    const { stream, track } = makeStream();
    track.getSettings = vi.fn(() => ({ width: 640, height: 480, frameRate: 30, focusMode: 'continuous' }));
    track.getCapabilities = vi.fn(() => ({
      width: { max: 4096 },
      height: { max: 3072 },
      focusMode: ['manual', 'continuous'],
    }));
    const apply = vi.fn(async () => {});
    track.applyConstraints = apply;
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ videoWidth: 640, videoHeight: 480 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    await scan({ video, canvas, onResult });
    await flush(6);

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({ width: { ideal: 1920 }, height: { ideal: 1440 } });
  });

  it('能力表缺失 focusMode 时仍乐观尝试连续对焦，advanced 失败回退顶层写法', async () => {
    const { stream, track } = makeStream();
    track.getSettings = vi.fn(() => ({ width: 1080, height: 1920, frameRate: 30 }));
    track.getCapabilities = vi.fn(() => ({ width: { max: 1920 }, height: { max: 3840 } }));
    const apply = vi.fn(async (constraints) => {
      if (constraints.advanced) throw new Error('NotSupportedError');
    });
    track.applyConstraints = apply;
    globalThis.navigator.mediaDevices.getUserMedia = vi.fn(async () => stream);
    const video = makeVideo({ videoWidth: 1080, videoHeight: 1920 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    await scan({ video, canvas, onResult });
    await flush(6);

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[0][0]).toEqual({ advanced: [{ focusMode: 'continuous' }] });
    expect(apply.mock.calls[1][0]).toEqual({ focusMode: 'continuous' });
  });

  it('首轮流落到广角副摄时切回后置主摄（camera2 0）并停掉旧轨道', async () => {
    const secondary = makeStream();
    secondary.track.label = 'camera2 2, facing back';
    secondary.track.getSettings = vi.fn(() => ({ deviceId: 'dev-wide', width: 1080, height: 1920 }));
    secondary.track.getCapabilities = vi.fn(() => ({ focusMode: ['continuous'] }));
    const main = makeStream();
    main.track.label = 'camera2 0, facing back';
    main.track.getSettings = vi.fn(() => ({ deviceId: 'dev-main', width: 1080, height: 1920, focusMode: 'continuous' }));
    main.track.getCapabilities = vi.fn(() => ({ focusMode: ['continuous'] }));

    const gum = vi.fn()
      .mockResolvedValueOnce(secondary.stream)
      .mockResolvedValueOnce(main.stream);
    globalThis.navigator.mediaDevices.getUserMedia = gum;
    globalThis.navigator.mediaDevices.enumerateDevices = vi.fn(async () => [
      { kind: 'videoinput', deviceId: 'dev-main', label: 'camera2 0, facing back' },
      { kind: 'videoinput', deviceId: 'dev-wide', label: 'camera2 2, facing back (ultra-wide)' },
    ]);
    const video = makeVideo({ videoWidth: 1080, videoHeight: 1920 });
    const canvas = makeCanvas();
    const onResult = vi.fn();

    await scan({ video, canvas, onResult });
    await flush(6);

    expect(gum).toHaveBeenCalledTimes(2);
    expect(gum.mock.calls[1][0].video.deviceId).toEqual({ exact: 'dev-main' });
    expect(secondary.track.stop).toHaveBeenCalled();
    expect(main.track.stop).toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledTimes(1);
  });
});

describe('主摄选择与分辨率升级纯函数', () => {
  it('副摄标签排除并优先 camera2 0；标签为空/已是主摄时不切换', () => {
    const devices = [
      { kind: 'videoinput', deviceId: 'wide', label: 'camera2 2, facing back (ultra-wide)' },
      { kind: 'videoinput', deviceId: 'main', label: 'camera2 0, facing back' },
      { kind: 'videoinput', deviceId: 'macro', label: 'camera2 3, facing back (macro)' },
    ];
    expect(pickMainRearCamera(devices, { deviceId: 'wide', label: 'camera2 2, facing back (ultra-wide)' })).toBe('main');
    expect(pickMainRearCamera(devices, { deviceId: 'main', label: 'camera2 0, facing back' })).toBe('');
    expect(pickMainRearCamera(devices, { deviceId: '', label: 'camera2 2, facing back' })).toBe('main');
    expect(pickMainRearCamera([], {})).toBe('');
    expect(pickMainRearCamera([
      { kind: 'videoinput', deviceId: 'a', label: '' },
      { kind: 'videoinput', deviceId: 'b', label: '' },
    ], { deviceId: 'a', label: '' })).toBe('');
  });

  it('低分辨率流按方向升到目标长边，1080p 及以上返回 null 不做降采样', () => {
    expect(buildResolutionUpgrade({ width: 720, height: 1280 }, { width: { max: 1920 }, height: { max: 3840 } }))
      .toEqual({ width: { ideal: 1080 }, height: { ideal: 1920 } });
    expect(buildResolutionUpgrade({ width: 640, height: 480 }, { width: { max: 4096 }, height: { max: 3072 } }))
      .toEqual({ width: { ideal: 1920 }, height: { ideal: 1440 } });
    expect(buildResolutionUpgrade({ width: 1080, height: 1920 }, { width: { max: 1920 }, height: { max: 3840 } })).toBeNull();
    expect(buildResolutionUpgrade({ width: 2160, height: 3840 }, { width: { max: 4096 }, height: { max: 4096 } })).toBeNull();
    expect(buildResolutionUpgrade(null, null)).toBeNull();
    expect(CAMERA_TARGET_LONG_SIDE).toBe(1920);
  });
});
