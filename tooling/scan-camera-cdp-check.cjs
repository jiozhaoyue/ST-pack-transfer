#!/usr/bin/env node
/**
 * 扫码摄像头实机校验（原生无头 CDP + 假摄像头，零 Playwright、零新装包）。
 *
 * 为什么必须单列这条探针：2026-12-09 用户实测「打开摄像头浏览器闪退」，
 * 纯函数单测看不到真实 `<video>` 解码、`getUserMedia` 轨道、画布读回与内存峰值。
 * 本探针在真实无头 Chromium 里用 `--use-fake-ui-for-media-stream` 与
 * `--use-fake-device-for-media-stream` 打开扫码层，验证：
 *
 *  1. 点击「扫码」后扫码层保持打开，状态进入 camera，<video> 有 live 轨道且 readyState>=2；
 *  2. pageerror 与 console.error 严格为 0；
 *  3. 注入 4032×3024 高分辨率假流（模拟不遵守 ideal/max 的手机后置摄像头）：
 *     打开后页面不崩溃，解码画布被锁到 FRAME_MAX_SIDE 以内，堆内存不膨胀；
 *  4. 关闭扫码层后轨道全部 stopped / ended，srcObject 置空，遮罩隐藏；
 *  5. 权限拒绝（NotAllowedError）时落 fallback 且层不关闭，「拍照/选图」按钮可见。
 *
 * 用法：node tooling/scan-camera-cdp-check.cjs [--port 3040] [--timeout 30000]
 * 退出码：全部通过 0，任一失败 1。
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 3040;
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const MAX_FRAME_SIDE = 640;

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT, timeout: 30000 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') out.port = Number(argv[++i]) || DEFAULT_PORT;
    else if (argv[i] === '--timeout') out.timeout = Number(argv[++i]) || 30000;
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

async function waitHttp(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false));
      req.setTimeout(3000, () => { req.destroy(); resolve(false); });
    });
    if (ok) return true;
    await sleep(200);
  }
  return false;
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* 继续找 */ }
  }
  throw new Error('未找到 Chromium / Chrome（禁止新装，请设置 CHROMIUM_PATH）');
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
      this.ws.addEventListener('message', (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.id !== undefined) {
          const slot = this.pending.get(msg.id);
          if (!slot) return;
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(`${slot.method}: ${msg.error.message}`));
          else slot.resolve(msg.result);
          return;
        }
        for (const fn of this.handlers.get(msg.method) || []) {
          try { fn(msg.params); } catch { /* 单监听器异常不影响其它 */ }
        }
      });
    });
  }

  on(method, fn) {
    const list = this.handlers.get(method) || [];
    list.push(fn);
    this.handlers.set(method, list);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时: ${method}`));
        }
      }, 20000);
    });
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate failed';
      throw new Error(desc.split('\n')[0]);
    }
    return res.result?.value;
  }

  close() { try { this.ws?.close(); } catch { /* 已关闭 */ } }
}

async function openCdpTab(debugPort, url) {
  const list = await fetchJson(`http://127.0.0.1:${debugPort}/json/list`);
  const page = list.find((t) => t.type === 'page') || list[0];
  if (!page) throw new Error('未找到 page target');
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.navigate', { url });
  return cdp;
}

async function dismissOverlays(cdp) {
  await cdp.eval(`(() => {
    document.getElementById('tutorial-skip')?.click();
    document.getElementById('tutorial-banner-exit')?.click();
    const ov = document.getElementById('st-pt-tutorial-overlay');
    if (ov) ov.classList.remove('open');
    for (const d of document.querySelectorAll('dialog[open]')) { try { d.close(); } catch {} }
    document.getElementById('modal-close')?.click();
    return true;
  })()`);
  await sleep(350);
}

async function openLanView(cdp) {
  await cdp.eval(`(() => {
    document.querySelector('[data-transfer-tab="lan"]')?.click();
    document.querySelector('[data-wbview="transfer"]')?.click();
    return true;
  })()`);
  await sleep(450);
}

async function readScanState(cdp) {
  return cdp.eval(`(() => {
    const box = document.getElementById('lan-scan');
    const video = document.getElementById('lan-scan-video');
    const canvas = document.getElementById('lan-scan-canvas');
    const status = document.getElementById('lan-scan-status');
    const error = document.getElementById('lan-scan-error');
    const fallback = document.getElementById('lan-scan-fallback');
    const pickBtn = document.getElementById('lan-scan-pick-btn');
    const tracks = video && video.srcObject && typeof video.srcObject.getTracks === 'function'
      ? video.srcObject.getTracks().map((t) => ({ kind: t.kind, readyState: t.readyState, enabled: t.enabled }))
      : [];
    return {
      boxHidden: Boolean(box && box.hidden),
      boxDisplay: box ? getComputedStyle(box).display : null,
      statusState: status?.dataset?.state || '',
      statusText: status?.textContent || '',
      errorHidden: error ? Boolean(error.hidden) : null,
      errorText: error?.textContent || '',
      fallbackHidden: fallback ? Boolean(fallback.hidden) : null,
      pickHidden: pickBtn ? Boolean(pickBtn.hidden) : null,
      videoHidden: video ? Boolean(video.hidden) : null,
      videoReadyState: video ? video.readyState : -1,
      videoWidth: video ? video.videoWidth : 0,
      videoHeight: video ? video.videoHeight : 0,
      videoPaused: video ? video.paused : null,
      videoMuted: video ? video.muted : null,
      hasSrcObject: Boolean(video && video.srcObject),
      tracks,
      canvasWidth: canvas ? canvas.width : 0,
      canvasHeight: canvas ? canvas.height : 0,
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    };
  })()`);
}

function check(results, name, ok, detail = '') {
  results.push({ name, ok, detail });
  process.stdout.write(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

async function runScenario(cdp, label, viewport, results) {
  const errors = [];
  const collect = (params) => {
    if (params?.exceptionDetails) {
      errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text || 'exception');
    }
  };
  const consoleErrors = [];
  cdp.on('Runtime.exceptionThrown', collect);
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  cdp.on('Inspector.targetCrashed', () => errors.push('TARGET_CRASHED'));

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.width <= 480,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.width <= 480 });
  await sleep(250);

  await dismissOverlays(cdp);
  await openLanView(cdp);

  const clicked = await cdp.eval(`(() => {
    const b = document.getElementById('lan-peer-btn-scan');
    if (!b) return 'no-btn';
    b.click();
    return 'clicked';
  })()`);
  check(results, `${label}: 扫码按钮可点击`, clicked === 'clicked', clicked);
  await sleep(1600);

  const opened = await readScanState(cdp);
  check(results, `${label}: 扫码层保持打开`, opened.boxHidden === false && opened.boxDisplay !== 'none',
    JSON.stringify({ hidden: opened.boxHidden, display: opened.boxDisplay }));
  check(results, `${label}: 进入 camera 状态`, opened.statusState === 'camera', `${opened.statusState} / ${opened.statusText}`);
  check(results, `${label}: 视频轨道 live 且画面就绪`,
    opened.hasSrcObject && opened.tracks.some((t) => t.readyState === 'live') && opened.videoReadyState >= 2,
    JSON.stringify({ ready: opened.videoReadyState, size: `${opened.videoWidth}x${opened.videoHeight}`, tracks: opened.tracks }));

  /* 关闭：轨道必须全停、srcObject 置空、遮罩隐藏。 */
  await cdp.eval(`document.getElementById('lan-scan-cancel')?.click()`);
  await sleep(400);
  const closed = await readScanState(cdp);
  check(results, `${label}: 关闭后遮罩隐藏且 srcObject 置空`,
    closed.boxHidden === true && closed.hasSrcObject === false && closed.videoHidden === true,
    JSON.stringify({ boxHidden: closed.boxHidden, hasSrc: closed.hasSrcObject, videoHidden: closed.videoHidden }));
  check(results, `${label}: 关闭后无 live 轨道`, closed.tracks.length === 0 || closed.tracks.every((t) => t.readyState !== 'live'),
    JSON.stringify(closed.tracks));

  check(results, `${label}: 零 pageerror`, errors.length === 0, errors.join(' | '));
  check(results, `${label}: 零 console.error`, consoleErrors.length === 0, consoleErrors.join(' | '));
  return { errors, consoleErrors };
}

async function runHighResScenario(cdp, results) {
  const errors = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    errors.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception');
  });
  cdp.on('Inspector.targetCrashed', () => errors.push('TARGET_CRASHED'));

  await dismissOverlays(cdp);
  await openLanView(cdp);

  /* 注入 4032×3024 canvas 假流：模拟不遵守 ideal/max 的手机后置摄像头。 */
  await cdp.eval(`(() => {
    const c = document.createElement('canvas');
    c.width = 4032;
    c.height = 3024;
    const ctx = c.getContext('2d');
    let n = 0;
    const draw = () => {
      n += 1;
      ctx.fillStyle = 'rgb(' + ((n * 37) % 255) + ',' + ((n * 91) % 255) + ',' + ((n * 53) % 255) + ')';
      ctx.fillRect(0, 0, 4032, 3024);
      requestAnimationFrame(draw);
    };
    draw();
    window.__scanHighResStream = c.captureStream(15);
    navigator.mediaDevices.getUserMedia = async () => window.__scanHighResStream;
    return true;
  })()`);

  await cdp.eval(`document.getElementById('lan-peer-btn-scan')?.click()`);
  await sleep(2200);
  const opened = await readScanState(cdp);
  check(results, '4032×3024 假流: 扫码层保持打开且进入 camera',
    opened.boxHidden === false && opened.statusState === 'camera',
    JSON.stringify({ statusState: opened.statusState, hidden: opened.boxHidden }));
  check(results, '4032×3024 假流: 视频尺寸被轨道级约束压到 1920×1080 以内',
    opened.videoWidth > 0 && opened.videoHeight > 0
      && opened.videoWidth <= 1920 && opened.videoHeight <= 1080,
    `${opened.videoWidth}x${opened.videoHeight}`);
  check(results, '4032×3024 假流: 解码画布被限制在 640 边长内',
    opened.canvasWidth > 0 && opened.canvasHeight > 0
      && Math.max(opened.canvasWidth, opened.canvasHeight) <= MAX_FRAME_SIDE,
    `${opened.canvasWidth}x${opened.canvasHeight}`);
  check(results, '4032×3024 假流: 堆内存未失控（< 256 MB）',
    opened.heapMB === null || opened.heapMB < 256,
    `${opened.heapMB} MB`);

  await cdp.eval(`document.getElementById('lan-scan-cancel')?.click()`);
  await sleep(350);
  const closed = await readScanState(cdp);
  check(results, '4032×3024 假流: 关闭后无 live 轨道',
    closed.tracks.length === 0 || closed.tracks.every((t) => t.readyState !== 'live'),
    JSON.stringify(closed.tracks));
  check(results, '4032×3024 假流: 零 pageerror / 崩溃', errors.length === 0, errors.join(' | '));
}

async function runDeniedScenario(cdp, results) {
  await dismissOverlays(cdp);
  await openLanView(cdp);
  await cdp.eval(`(() => {
    const err = new Error('Permission denied');
    err.name = 'NotAllowedError';
    navigator.mediaDevices.getUserMedia = async () => { throw err; };
    return true;
  })()`);
  await cdp.eval(`document.getElementById('lan-peer-btn-scan')?.click()`);
  await sleep(900);
  const opened = await readScanState(cdp);
  check(results, '权限拒绝: 落 fallback 且层不关闭',
    opened.boxHidden === false && opened.statusState === 'fallback' && opened.fallbackHidden === false,
    JSON.stringify({ state: opened.statusState, hidden: opened.boxHidden, fallback: opened.fallbackHidden }));
  check(results, '权限拒绝: 拍照/选图按钮可见且错误原因可见',
    opened.pickHidden === false && opened.errorHidden === false && opened.errorText.length > 0,
    JSON.stringify({ pickHidden: opened.pickHidden, errorHidden: opened.errorHidden, errorText: opened.errorText }));
  check(results, '权限拒绝: 视频元素被隐藏且无残留轨道',
    opened.videoHidden === true && opened.tracks.length === 0,
    JSON.stringify({ videoHidden: opened.videoHidden, tracks: opened.tracks }));
  await cdp.eval(`document.getElementById('lan-scan-cancel')?.click()`);
  await sleep(250);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const distDir = path.join(REPO_ROOT, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('缺少 dist/index.html，请先运行 npm run build');
  }
  const url = `http://127.0.0.1:${args.port}/`;

  let ownServer = null;
  const up = await waitHttp(url, 1500);
  if (!up) {
    ownServer = spawn('python3', ['-m', 'http.server', String(args.port), '--bind', '127.0.0.1', '--directory', distDir], {
      stdio: 'ignore',
      detached: true,
    });
    const ok = await waitHttp(url, 8000);
    if (!ok) throw new Error(`静态服务未就绪：${url}`);
  }

  const chromium = findChromium();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-scan-cdp-'));
  const chrome = spawn(chromium, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--enable-precise-memory-info',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${DESKTOP.width},${DESKTOP.height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let wsEndpoint = '';
  chrome.stderr.on('data', (buf) => {
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(buf));
    if (m) wsEndpoint = m[1];
  });

  const deadline = Date.now() + args.timeout;
  while (!wsEndpoint) {
    if (Date.now() > deadline) throw new Error('Chromium 未输出 DevTools 端点');
    await sleep(200);
  }

  const debugPort = new URL(wsEndpoint).port;
  const results = [];
  let cdp = null;

  try {
    cdp = await openCdpTab(debugPort, url);
    await sleep(3200);
    const env = await cdp.eval(`(() => ({
      hasApp: Boolean(document.getElementById('app')),
      secure: window.isSecureContext,
      hasMedia: Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    }))()`);
    check(results, '页面加载: 工作台存在且安全上下文可用摄像头',
      env.hasApp && env.secure && env.hasMedia, JSON.stringify(env));

    await runScenario(cdp, '桌面 1440×900', DESKTOP, results);
    await runScenario(cdp, '手机 390×844', MOBILE, results);
    await runHighResScenario(cdp, results);
    await runDeniedScenario(cdp, results);

    const failed = results.filter((r) => !r.ok);
    process.stdout.write(`\n扫码摄像头实机校验：${results.length - failed.length}/${results.length} 通过\n`);
    if (failed.length) {
      process.stderr.write(`失败项：\n${failed.map((r) => `  - ${r.name}: ${r.detail}`).join('\n')}\n`);
      process.exitCode = 1;
    }
  } finally {
    try { cdp?.close(); } catch { /* 已关闭 */ }
    try { chrome.kill('SIGTERM'); } catch { /* 已退出 */ }
    if (ownServer) {
      try { process.kill(-ownServer.pid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

main().catch((err) => {
  process.stderr.write(`扫码摄像头实机校验失败：${err?.message || err}\n`);
  process.exit(1);
});
