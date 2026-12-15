/**
 * 局域网扫码控制器 + QR 图片解码单测（2026-12-05）
 *
 * ## 覆盖的线上断点
 *
 * 1. 手机经 `http://192.168.x.x` 打开时 `isSecureContext === false`，
 *    浏览器禁用 `getUserMedia`。旧实现直接 `finishLanScan()` 关层 → 用户
 *    只看到「进了二维码却不是摄像头」。**本测试钉死：必须落 fallback 且层不关。**
 * 2. 权限拒绝 / 无摄像头同样是预期路径，不是异常出口。
 * 3. 非 HTTPS 环境仍要能扫：系统拍照或相册选图 → 离线解出二维码文本。
 * 4. 取消后迟到的异步回调不得再改写状态或触发回调。
 *
 * ## 边界
 *
 * 用仓库既有的 `installMinimalDom()`（无 jsdom 依赖）与手写 qr 替身。
 * 证明的是**状态机与接线正确**，不是像素与真实摄像头行为。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createLanScanController, SCAN_STATES } from '../src/ui/lan-scan-controller.js';
import { isOurCode, normalizeCodeText, fitImageSize } from '../src/ui/qr.js';
import { installMinimalDom, makeElement } from './helpers/minimal-dom.js';
import { localeOf } from '../src/i18n/index.js';

const CODE = 'SZC1.z.hbGVsbG8td29ybGQ';

/** 造一组元素桩；`installMinimalDom` 的 getElementById 会稳定返回同一实例。 */
function makeEls() {
  return {
    root: makeElement('div'),
    video: makeElement('video'),
    canvas: makeElement('canvas'),
    status: makeElement('div'),
    error: makeElement('p'),
    fallback: makeElement('div'),
    pickBtn: makeElement('button'),
    fileInput: makeElement('input'),
  };
}

/** qr 适配器替身：默认「相机可用 + 不命中」，各用例按需覆盖。 */
function makeQrStub(overrides = {}) {
  return {
    isOurCode,
    cameraSupported: () => true,
    scan: vi.fn(async () => () => {}),
    decodeImageFile: vi.fn(async () => null),
    ...overrides,
  };
}

let uninstall = null;

beforeEach(() => {
  uninstall = installMinimalDom();
});

afterEach(() => {
  if (uninstall) uninstall();
  uninstall = null;
  vi.restoreAllMocks();
});

/* ─────────────────────────────── 码判定 ─────────────────────────────── */

describe('isOurCode：本工具码判定', () => {
  it('真实取件码（z / n 两种标志位）判为真', () => {
    expect(isOurCode(CODE)).toBe(true);
    expect(isOurCode('SZC1.n.aGVsbG8')).toBe(true);
  });

  it('前后空白与换行不影响判定', () => {
    expect(isOurCode(`  ${CODE}  `)).toBe(true);
    expect(isOurCode(`\n${CODE}\r\n`)).toBe(true);
    expect(isOurCode(`\t${CODE}\t`)).toBe(true);
  });

  it('粘贴时混入的零宽字符会被剥掉', () => {
    const dirty = `SZ\u200bC1.z.\ufeffaGVsbG8`;
    expect(normalizeCodeText(dirty)).toBe('SZC1.z.aGVsbG8');
    expect(isOurCode(dirty)).toBe(true);
  });

  it('前缀大小写被扫码器改写仍判为真，且归一化后下游可解析', () => {
    expect(isOurCode('szc1.z.aGVsbG8')).toBe(true);
    expect(isOurCode('Szc1.n.aGVsbG8')).toBe(true);
    /* 关键：`decodePickupCode` 要求 parts[0] 精确等于 PICKUP_PREFIX。
       归一化必须把前缀修成大写，同时**不能**动 base64url 负载的大小写。 */
    expect(normalizeCodeText('szc1.z.aGVsbG8')).toBe('SZC1.z.aGVsbG8');
    expect(normalizeCodeText('SzC1.n.AbCdEf')).toBe('SZC1.n.AbCdEf');
  });

  it('非本工具码与畸形码都判为假', () => {
    const others = [
      'https://example.com',
      '{"role":"offer"}',
      'SZC1',                 // 缺分隔符
      'SZC1.z',               // 缺负载
      'SZC1.z.',              // 空负载
      'SZC2.z.aGVsbG8',       // 前缀不同
      'xxSZC1.z.aGVsbG8',     // 前缀不在开头
      'SZC1.x.aGVsbG8',       // 标志位不认识
      '',
      '   ',
      null,
      undefined,
      42,
      {},
    ];
    for (const s of others) expect(isOurCode(s), String(s)).toBe(false);
  });
});

describe('fitImageSize：图片缩放上限', () => {
  it('大图按短边等比缩到上限内', () => {
    expect(fitImageSize(4000, 3000, 1600)).toEqual({ width: 1600, height: 1200 });
    expect(fitImageSize(3000, 4000, 1600)).toEqual({ width: 1200, height: 1600 });
  });

  it('小图不放大', () => {
    expect(fitImageSize(320, 240, 1600)).toEqual({ width: 320, height: 240 });
  });

  it('非法尺寸返回 0，交给调用方判失败', () => {
    expect(fitImageSize(0, 100)).toEqual({ width: 0, height: 0 });
    expect(fitImageSize(undefined, undefined)).toEqual({ width: 0, height: 0 });
  });
});

/* ───────────────────────────── 状态转移 ───────────────────────────── */

describe('扫码状态机：正常路径', () => {
  it('初始为 idle，且未打开', () => {
    const ctl = createLanScanController({ qrApi: makeQrStub(), els: makeEls() });
    expect(ctl.getState()).toBe(SCAN_STATES.IDLE);
    expect(ctl.isOpen()).toBe(false);
  });

  it('start 成功后进入 camera，并把取景层打开', async () => {
    const els = makeEls();
    els.root.hidden = true;
    const ctl = createLanScanController({ qrApi: makeQrStub(), els });
    const state = await ctl.start('peer');
    expect(state).toBe(SCAN_STATES.CAMERA);
    expect(ctl.isOpen()).toBe(true);
    expect(els.root.hidden).toBe(false);
    expect(els.fallback.hidden).toBe(true);
    expect(ctl.getKind()).toBe('peer');
  });

  it('状态变化按 idle→starting→camera 顺序上报', async () => {
    const seen = [];
    const ctl = createLanScanController({
      qrApi: makeQrStub(),
      els: makeEls(),
      onChange: (state) => seen.push(state),
    });
    await ctl.start();
    expect(seen).toEqual([SCAN_STATES.STARTING, SCAN_STATES.CAMERA]);
  });

  it('命中本工具码 → hit，回调带原始码与场景，并停流', async () => {
    const els = makeEls();
    let stopperCalls = 0;
    const stopFn = () => { stopperCalls += 1; };
    const onResult = vi.fn();
    const scan = vi.fn(async ({ onDetect }) => {
      /* 模拟取景第一帧就命中 */
      onDetect(CODE);
      return stopFn;
    });
    const ctl = createLanScanController({
      qrApi: makeQrStub({ scan }),
      els,
      onResult,
    });
    await ctl.start('offer');
    expect(ctl.getState()).toBe(SCAN_STATES.HIT);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult.mock.calls[0][0]).toBe(CODE);
    expect(onResult.mock.calls[0][1]).toBe('offer');
    expect(els.status.dataset.state).toBe(SCAN_STATES.HIT);
    expect(stopperCalls).toBeGreaterThan(0);
  });

  it('非本工具码让扫描继续（onDetect 返回 false）', async () => {
    let acceptReturn = null;
    const scan = vi.fn(async ({ onDetect }) => {
      acceptReturn = onDetect('https://example.com');
      return () => {};
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els: makeEls() });
    await ctl.start();
    expect(acceptReturn).toBe(false);
    expect(ctl.getState()).toBe(SCAN_STATES.CAMERA);
  });

  it('同一帧同时触发 onDetect 与 onResult 时只结算一次（防重复连接）', async () => {
    const onResult = vi.fn();
    const scan = vi.fn(async ({ onDetect, onResult: emitResult }) => {
      onDetect(CODE);
      emitResult(CODE);
      return () => {};
    });
    const ctl = createLanScanController({
      qrApi: makeQrStub({ scan }),
      els: makeEls(),
      onResult,
    });
    await ctl.start('peer');
    expect(ctl.getState()).toBe(SCAN_STATES.HIT);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(CODE, 'peer');
  });

  it('重开扫码会重置命中幂等标记，新会话仍能命中', async () => {
    const onResult = vi.fn();
    let hits = 0;
    const scan = vi.fn(async ({ onDetect }) => {
      hits += 1;
      if (hits === 1) onDetect(CODE);
      return () => {};
    });
    const ctl = createLanScanController({
      qrApi: makeQrStub({ scan }),
      els: makeEls(),
      onResult,
    });
    await ctl.start('peer');
    expect(ctl.getState()).toBe(SCAN_STATES.HIT);
    ctl.stop();
    await ctl.start('peer');
    expect(ctl.getState()).toBe(SCAN_STATES.CAMERA);
  });
});

/* ───────────────────── 关键不变量：失败绝不关层 ───────────────────── */

describe('扫码状态机：相机失败必须落 fallback 且不关层', () => {
  it('非安全上下文 → fallback，不调用 getUserMedia，层保持打开', async () => {
    const els = makeEls();
    els.root.hidden = true;
    const scan = vi.fn(async () => () => {});
    const cameraSupported = vi.fn(() => false);
    /* 模拟 http://192.168.x.x：浏览器把 isSecureContext 置 false */
    globalThis.window.isSecureContext = false;

    const ctl = createLanScanController({
      qrApi: makeQrStub({ scan, cameraSupported }),
      els,
    });
    const state = await ctl.start('peer');

    expect(state).toBe(SCAN_STATES.FALLBACK);
    expect(ctl.isOpen()).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    expect(els.root.hidden).toBe(false);
    expect(els.fallback.hidden).toBe(false);
    expect(els.error.hidden).toBe(false);
    expect(els.error.textContent).toBe(localeOf('zh-CN')['qr.fallbackInsecure']);
  });

  it('权限被拒绝 → fallback，且显示相机原因的原文', async () => {
    const els = makeEls();
    const scan = vi.fn(async ({ onError }) => {
      onError('Camera unavailable: Permission denied', { reason: 'permission' });
      return () => {};
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els });
    const state = await ctl.start();

    expect(state).toBe(SCAN_STATES.FALLBACK);
    expect(ctl.isOpen()).toBe(true);
    expect(els.fallback.hidden).toBe(false);
    expect(els.error.textContent).toBe('Camera unavailable: Permission denied');
  });

  it('无摄像头 → fallback 而非 error', async () => {
    const scan = vi.fn(async ({ onError }) => {
      onError('', { reason: 'nocamera' });
      return () => {};
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els: makeEls() });
    expect(await ctl.start()).toBe(SCAN_STATES.FALLBACK);
    expect(ctl.getState()).not.toBe(SCAN_STATES.ERROR);
  });

  it('scan 直接抛错也落 fallback，不冒泡到调用方', async () => {
    const scan = vi.fn(async () => { throw new Error('boom'); });
    const els = makeEls();
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els });
    await expect(ctl.start()).resolves.toBe(SCAN_STATES.FALLBACK);
    expect(els.fallback.hidden).toBe(false);
  });

  it('没有实时解码能力时不判死，仍开兜底通道', async () => {
    const els = makeEls();
    const ctl = createLanScanController({
      qrApi: makeQrStub({ scan: undefined }),
      els,
    });
    expect(await ctl.start()).toBe(SCAN_STATES.FALLBACK);
    expect(els.pickBtn.hidden).toBe(false);
  });
});

/* ──────────────────────── 图片兜底通道 ──────────────────────── */

describe('图片兜底：拍照 / 相册识别', () => {
  it('图片解出本工具码 → hit 并回调', async () => {
    const onResult = vi.fn();
    const decodeImageFile = vi.fn(async () => `  ${CODE}  `);
    const els = makeEls();
    const ctl = createLanScanController({
      qrApi: makeQrStub({ decodeImageFile, cameraSupported: () => false }),
      els,
      onResult,
    });
    await ctl.start('answer');
    const file = { name: 'shot.jpg', type: 'image/jpeg' };

    const result = await ctl.acceptFile(file);

    expect(decodeImageFile).toHaveBeenCalledWith(file);
    expect(result).toBe(`  ${CODE}  `);
    /* 回调拿到归一化后的码：解析器期望无空白。 */
    expect(onResult.mock.calls[0][0]).toBe(CODE);
    expect(ctl.getState()).toBe(SCAN_STATES.HIT);
  });

  it('图片里是别的二维码 → 留在 fallback 并提示，可继续重拍', async () => {
    const decodeImageFile = vi.fn(async () => 'https://example.com');
    const els = makeEls();
    const ctl = createLanScanController({
      qrApi: makeQrStub({ decodeImageFile, cameraSupported: () => false }),
      els,
    });
    await ctl.start();
    expect(await ctl.acceptFile({ name: 'x.png' })).toBeNull();
    expect(ctl.getState()).toBe(SCAN_STATES.FALLBACK);
    expect(els.error.textContent).toBe(localeOf('zh-CN')['qr.scanOther']);
    expect(els.status.textContent).toBe(localeOf('zh-CN')['qr.scanFallbackIdle']);
    expect(els.status.textContent).not.toBe(els.error.textContent);
    expect(els.fallback.hidden).toBe(false);
  });

  it('图片里没有二维码 → 提示没识别到，层不关', async () => {
    const els = makeEls();
    const ctl = createLanScanController({
      qrApi: makeQrStub({ decodeImageFile: async () => null, cameraSupported: () => false }),
      els,
    });
    await ctl.start();
    expect(await ctl.acceptFile({ name: 'x.png' })).toBeNull();
    expect(els.error.textContent).toBe(localeOf('zh-CN')['qr.imageNoCode']);
    expect(els.status.textContent).toBe(localeOf('zh-CN')['qr.scanFallbackIdle']);
    expect(els.status.textContent).not.toBe(els.error.textContent);
    expect(els.error.hidden).toBe(false);
    expect(els.video.hidden).toBe(true);
    expect(ctl.isOpen()).toBe(true);
  });

  it('读图抛错 → 留在 fallback，让用户直接重选', async () => {
    const els = makeEls();
    const ctl = createLanScanController({
      qrApi: makeQrStub({
        decodeImageFile: async () => { throw new Error('unsupported'); },
        cameraSupported: () => false,
      }),
      els,
    });
    await ctl.start();
    expect(await ctl.acceptFile({ name: 'x.heic' })).toBeNull();
    expect(ctl.getState()).toBe(SCAN_STATES.FALLBACK);
    expect(els.fallback.hidden).toBe(false);
  });

  it('选图按钮点击会打开文件输入，并重置 value 以便再选同一张', async () => {
    const els = makeEls();
    const clickSpy = vi.fn();
    els.fileInput.click = clickSpy;
    els.fileInput.value = 'C:\\fakepath\\a.jpg';
    const ctl = createLanScanController({
      qrApi: makeQrStub({ decodeImageFile: async () => null, cameraSupported: () => false }),
      els,
    });
    expect(ctl.pickImage()).toBe(true);
    expect(clickSpy).toHaveBeenCalled();
    await ctl.acceptFile({ name: 'a.jpg' });
    expect(els.fileInput.value).toBe('');
  });
});

/* ───────────────────── 取消与清理（不留下常亮摄像头） ───────────────────── */

describe('取消与清理', () => {
  it('stop 后回到 idle，媒体轨道全部停止', async () => {
    const trackStop = vi.fn();
    const stream = { getTracks: () => [{ stop: trackStop }] };
    const stopper = vi.fn();
    const els = makeEls();
    const scan = vi.fn(async () => {
      els.video.srcObject = stream;
      return stopper;
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els });
    await ctl.start();
    expect(els.video.srcObject).toBe(stream);

    ctl.stop();

    expect(ctl.getState()).toBe(SCAN_STATES.IDLE);
    expect(stopper).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(els.video.srcObject).toBeNull();
    expect(ctl.isOpen()).toBe(false);
  });

  it('stop 会中止 AbortSignal，让挂起的取流作废', async () => {
    let signal = null;
    const scan = vi.fn(async (arg) => {
      signal = arg.signal;
      return () => {};
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els: makeEls() });
    await ctl.start();
    expect(signal.aborted).toBe(false);
    ctl.stop();
    expect(signal.aborted).toBe(true);
  });

  it('取消后迟到的图片解码结果不得再把层打开', async () => {
    let release = null;
    const decodeImageFile = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const onResult = vi.fn();
    const ctl = createLanScanController({
      qrApi: makeQrStub({ decodeImageFile, cameraSupported: () => false }),
      els: makeEls(),
      onResult,
    });
    await ctl.start();
    const pending = ctl.acceptFile({ name: 'slow.jpg' });

    ctl.stop();          // 用户在解图期间取消
    release(CODE);

    expect(await pending).toBeNull();
    expect(onResult).not.toHaveBeenCalled();
    expect(ctl.getState()).toBe(SCAN_STATES.IDLE);
  });

  it('stop 幂等：连续调用不抛错也不重复上报', async () => {
    const seen = [];
    const ctl = createLanScanController({
      qrApi: makeQrStub(),
      els: makeEls(),
      onChange: (s) => seen.push(s),
    });
    await ctl.start();
    seen.length = 0;
    ctl.stop();
    ctl.cancel();
    expect(seen).toEqual([SCAN_STATES.IDLE]);
  });

  it('重复 start 会先清理上一次会话', async () => {
    const stoppers = [];
    const scan = vi.fn(async () => {
      const fn = vi.fn();
      stoppers.push(fn);
      return fn;
    });
    const ctl = createLanScanController({ qrApi: makeQrStub({ scan }), els: makeEls() });
    await ctl.start('peer');
    await ctl.start('offer');
    expect(stoppers[0]).toHaveBeenCalled();
    expect(ctl.getKind()).toBe('offer');
  });
});

/* ─────────────────────── 文案与 i18n key 完整性 ─────────────────────── */

describe('扫码文案 key 已落地', () => {
  const REQUIRED = [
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
  ];

  it('zh-CN 与 en-US 都含全部扫码 key', () => {
    const zh = localeOf('zh-CN');
    const en = localeOf('en-US');
    for (const key of REQUIRED) {
      expect(typeof zh[key], `zh missing ${key}`).toBe('string');
      expect(typeof en[key], `en missing ${key}`).toBe('string');
    }
  });

  it('控制器导出的清单全部在 locale 中', async () => {
    const { SCAN_I18N_KEYS } = await import('../src/ui/lan-scan-controller.js');
    const zh = localeOf('zh-CN');
    const en = localeOf('en-US');
    const missing = SCAN_I18N_KEYS.filter((k) => typeof zh[k] !== 'string' || typeof en[k] !== 'string');
    expect(missing).toEqual([]);
  });
});

/* ─────────────────── 端到端解码：编码器 → jsQR 反向验证 ─────────────────── */

describe('离线图片解码：双引擎真的能解出二维码', () => {
  /**
   * 用本仓编码器生成二维码，再用 jsQR 解回来。
   * 这条链证明：`decodeImageSource` 依赖的 `window.jsQR` 入口与参数形态是对的，
   * 且取件码本身可被自己的解码器还原——不依赖真实摄像头或网络。
   */
  it('encodeSvg 生成的码能被 jsQR 解回原文', async () => {
    const { encodeSvg } = await import('../src/ui/qr.js');
    const svg = encodeSvg(CODE);
    expect(svg).toContain('<svg');

    /* 本仓 createSvgTag 的形态：viewBox 边长 = margin*2 + modules*cellSize，
       每个深色模块是一条 `M<x>,<y>l3,0 0,3 -3,0 0,-3z` 的 3px 矩形。 */
    const CELL = 3;
    const MARGIN = 2;
    const dim = Number(svg.match(/viewBox="0 0 (\d+) \d+"/)?.[1] || 0);
    expect(dim).toBeGreaterThan(0);
    const modules = Math.round((dim - MARGIN * 2) / CELL);
    expect(modules).toBeGreaterThan(20); // 版本 2 及以上

    const dark = new Set();
    for (const seg of svg.split('M').slice(1)) {
      const m = seg.match(/^(-?\d+),(-?\d+)l/);
      if (!m) continue;
      const mx = Math.round((Number(m[1]) - MARGIN) / CELL);
      const my = Math.round((Number(m[2]) - MARGIN) / CELL);
      if (mx >= 0 && my >= 0 && mx < modules && my < modules) dark.add(`${mx},${my}`);
    }
    expect(dark.size).toBeGreaterThan(0);

    /* 放大 4 倍 + 4 模块静区，得到 jsQR 易读的位图。 */
    const scale = 4;
    const quiet = 4;
    const px = (modules + quiet * 2) * scale;
    const data = new Uint8ClampedArray(px * px * 4).fill(255);
    for (const key of dark) {
      const [mx, my] = key.split(',').map(Number);
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const x = (mx + quiet) * scale + dx;
          const y = (my + quiet) * scale + dy;
          const at = (y * px + x) * 4;
          data[at] = 0; data[at + 1] = 0; data[at + 2] = 0; data[at + 3] = 255;
        }
      }
    }

    /* 直接调用仓库里的 vendor jsQR（与浏览器 window.jsQR 同一份代码）。 */
    const mod = await import('../src/vendor/jsqr.js');
    const jsQR = mod.default || mod.jsQR || globalThis.jsQR;
    const hit = jsQR(data, px, px);
    expect(hit?.data).toBe(CODE);
    expect(isOurCode(hit.data)).toBe(true);
  });
});
