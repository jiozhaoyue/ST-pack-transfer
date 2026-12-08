#!/usr/bin/env node
/**
 * 文档站截图：**只从教程演示模式采集**，绝不加载真实数据包。
 *
 * 产物：docs/public/assets/shots/<viewport>-<nn>-<name>.png（入库，公开圈，随 Pages 发布）
 * 用法：npm run build && npm run docs:shots [-- --port 3040] [-- --only desktop|mobile]
 *
 * 双引擎（2026-12-06 改造）：
 *  1. **playwright**：本机/本仓装了 `playwright` 时优先用它（API 更稳，`locator` 自带可操作性等待）。
 *  2. **原生 CDP**：没有 `playwright` 包时自动回退 —— 直接拉起系统 Chromium
 *     （`/usr/bin/chromium`、`chromium-browser`、`google-chrome`，或 `CHROME_PATH`）
 *     走 `--remote-debugging-port` + Node 原生 `WebSocket`（Node ≥ 22 内置，零 npm 依赖）。
 *     两张引擎实现同一份动作序列，`E2E page` 接口一致，故截图流程只写一遍。
 *
 * 安全顺序（真实事故的教训）：**先探测浏览器可用性，再清理输出目录**。
 * 旧实现先 `rmSync` 再 `launch()`，机器上没有浏览器时 24 张已入库的截图被删个精光、
 * 脚本随即报错退出 —— 删掉的东西再也拿不回来（`docs:verify` 120 项全红）。
 *
 * 两条同样重要的实测前提（2026-12-06）：
 *  - **dist 必须是当前源码构建出来的**。拿 01:34 的旧 dist 去拍 02:22 改过的源码，
 *    页面行为已经变了（同一个分类行 `data-si-drill` 从 1 变成 0），截出来的图与代码不符，
 *    排查时极容易被误判成「引擎缺陷」。拍正式图前一律 `npm run build`。
 *  - 每张图都自动与上一张做**字节比对**，相同即告警（见 makeShot）：静默退化成副本
 *    是这类脚本最常见的失效方式，肉眼比对 24 张根本不现实。
 *
 * 依赖本地开发工具（e2e/ 不入库）：e2e/standalone/lib/static-server.cjs；playwright 可选。
 * CI 只跑 docs:verify，不跑本脚本。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { startStaticServer, DEFAULT_PORT } = require('../e2e/standalone/lib/static-server.cjs');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'docs', 'public', 'assets', 'shots');

/** 系统 Chromium 候选路径（按优先级；`CHROME_PATH` 永远第一） */
const CHROMIUM_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT, out: DEFAULT_OUT, only: 'all', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') out.port = Number(argv[++i]) || DEFAULT_PORT;
    else if (argv[i] === '--out') out.out = path.resolve(argv[++i]);
    else if (argv[i] === '--only') out.only = String(argv[++i] || 'all');
    else if (argv[i] === '--dry-run') out.dryRun = true;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 引擎探测：**清目录之前必须先跑完**
 * ------------------------------------------------------------------ */

/** 找系统 Chromium；返回可执行路径或 null（只查文件存在与可执行位，不启动） */
function findSystemChromium() {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* 下一个候选 */
    }
  }
  return null;
}

/** playwright 是否真的可用（本仓 require 或全局 npm root，与 e2e/lib/resolve-playwright 同策略） */
function findPlaywright() {
  try {
    // eslint-disable-next-line global-require
    return { mod: require('playwright'), source: '本仓 node_modules' };
  } catch {
    /* 落到全局 */
  }
  try {
    const globalRoot = require('node:child_process')
      .execFileSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 8000 })
      .trim();
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const mod = require(path.join(globalRoot, 'playwright'));
    return { mod, source: globalRoot };
  } catch {
    return null;
  }
}

/**
 * 选定截图引擎。**只探测、不启动浏览器**。
 * @returns {{kind: 'playwright'|'cdp', detail: string, playwright?: object, chromium?: string}}
 */
function detectEngine() {
  const pw = findPlaywright();
  if (pw) return { kind: 'playwright', detail: `playwright（${pw.source}）`, playwright: pw.mod };
  const chromium = findSystemChromium();
  if (chromium) return { kind: 'cdp', detail: `系统 Chromium + 原生 WebSocket CDP（${chromium}）`, chromium };
  throw new Error(
    '没有可用浏览器：既未安装 `playwright` 包，也找不到系统 Chromium。\n'
      + `已探测路径：${CHROMIUM_CANDIDATES.join(', ')}\n`
      + '装一个即可（如 `pacman -S chromium` / `apt install chromium`），或用 CHROME_PATH 指向浏览器可执行文件。\n'
      + '注意：本脚本在探测失败时**不会**清理输出目录，已入库截图保持原样。',
  );
}

/* ------------------------------------------------------------------ *
 * 原生 CDP 引擎（无 playwright 时的回退）
 *
 * 目标不是复刻 playwright，而是**只补齐本脚本用到的 API 子集**：
 *   browser.newContext(opts) → ctx.addInitScript / ctx.newPage / ctx.close
 *   page.goto / waitForFunction / waitForTimeout / waitForSelector / evaluate /
 *   locator(sel).count() / locator(sel).first().count() / locator(sel).first().click() /
 *   screenshot({path}) / keyboard.press / on('pageerror')
 * 点击一律用 DOM `el.click()`：与旧实现 clickIf 的兜底同语义（本脚本只需触发 handler）。
 * ------------------------------------------------------------------ */

/** 有界等待：轮询直到 fn 返回真值或超时（不用无限循环） */
async function waitUntil(fn, timeoutMs, intervalMs = 80, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastError ? ` / ${lastError.message}` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 把 `:visible` 从选择器里剥掉并返回是否要求可见（playwright 私有伪类，CSS 不认） */
function splitVisiblePseudo(selector) {
  const wantsVisible = /:visible\b/.test(selector);
  return { css: selector.replace(/:visible\b/g, '').trim() || '*', wantsVisible };
}

class CdpPage {
  constructor(cdp, sessionId) {
    this._cdp = cdp;
    this._sessionId = sessionId;
  }

  _send(method, params = {}) {
    return this._cdp.send(method, params, this._sessionId);
  }

  /** Runtime.evaluate（返回 by value；函数体内部异常按 playwright 语义抛出） */
  async _eval(expression, { awaitPromise = false } = {}) {
    const res = await this._send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate 失败';
      throw new Error(String(detail).split('\n')[0]);
    }
    return res.result?.value;
  }

  async goto(url, options = {}) {
    const waitUntilEvent = options.waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired';
    const loaded = this._cdp.once(this._sessionId, waitUntilEvent);
    await this._send('Page.navigate', { url });
    await Promise.race([
      loaded,
      new Promise((resolve) => setTimeout(resolve, 30_000)),
    ]);
  }

  async waitForFunction(fn, arg = null, options = {}) {
    const timeout = options.timeout ?? 30_000;
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    return waitUntil(() => this._eval(expression), timeout, 100, 'waitForFunction');
  }

  async waitForTimeout(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async waitForSelector(selector, options = {}) {
    const timeout = options.timeout ?? 30_000;
    const { css } = splitVisiblePseudo(selector);
    return waitUntil(
      () => this._eval(`!!document.querySelector(${JSON.stringify(css)})`),
      timeout,
      100,
      `waitForSelector(${selector})`,
    );
  }

  async evaluate(fn, ...args) {
    return this._eval(`(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(', ')})`);
  }

  locator(selector) {
    const page = this;
    const { css, wantsVisible } = splitVisiblePseudo(selector);
    const visibleClause = wantsVisible
      ? `.filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')`
      : '';
    const countExpr = `[...document.querySelectorAll(${JSON.stringify(css)})]${visibleClause}.length`;

    const make = (nth) => ({
      async count() {
        const total = await page._eval(countExpr);
        if (nth === null) return total;
        return Math.max(0, Math.min(1, total - nth));
      },
      first() {
        return make(0);
      },
      async click(options = {}) {
        const timeout = options.timeout ?? 5000;
        const index = nth ?? 0;
        await waitUntil(
          () => page._eval(`(() => {
            const list = [...document.querySelectorAll(${JSON.stringify(css)})]${visibleClause};
            const el = list[${index}];
            if (!el) return false;
            el.click();
            return true;
          })()`),
          timeout,
          100,
          `click(${selector})`,
        );
      },
      async isVisible() {
        return page._eval(`(() => {
          const list = [...document.querySelectorAll(${JSON.stringify(css)})]${visibleClause};
          return list.length > 0;
        })()`);
      },
    });
    return make(null);
  }

  async screenshot({ path: outPath } = {}) {
    const { data } = await this._send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    if (!outPath) return Buffer.from(data, 'base64');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
    return null;
  }

  get keyboard() {
    const page = this;
    return {
      async press(key) {
        const keyCode = { Escape: 27, Enter: 13, Tab: 9 }[key] ?? 0;
        await page._send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
        await page._send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
      },
    };
  }

  on(event, cb) {
    this._cdp.on(`${this._sessionId}:${event}`, cb);
    return this;
  }
}

class CdpContext {
  constructor(browser, targetId, sessionId, options) {
    this._browser = browser;
    this._targetId = targetId;
    this._sessionId = sessionId;
    this._options = options;
    this._initScripts = [];
  }

  async addInitScript(fn, arg = null) {
    const source = `(${fn.toString()})(${JSON.stringify(arg)})`;
    this._initScripts.push(source);
    await this._browser._send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source },
      this._sessionId,
    );
  }

  async newPage() {
    /* 传 browser 而不是私有 client：page 只需要「会话级 send + 事件订阅」两件事，
       browser 已把这两件事统一转给 CdpClient（见下面 send/on/once 三个转发方法）。 */
    const page = new CdpPage(this._browser, this._sessionId);
    this._browser._pages.push(page);
    return page;
  }

  async close() {
    try {
      await this._browser._send('Target.closeTarget', { targetId: this._targetId });
    } catch {
      /* 目标已消失 */
    }
  }
}

class CdpBrowser {
  constructor(proc, client, userDataDir) {
    this._proc = proc;
    this._client = client;
    this._userDataDir = userDataDir;
    this._pages = [];
    this._closed = false;
  }

  _send(method, params = {}, sessionId = null) {
    return this._client.send(method, params, sessionId);
  }

  /** 供 CdpPage 复用：带会话的协议调用 */
  send(method, params = {}, sessionId = null) {
    return this._client.send(method, params, sessionId);
  }

  /** 供 CdpPage 复用：会话事件订阅（`page.on('pageerror', …)`） */
  on(key, fn) {
    this._client.on(key, fn);
  }

  /** 供 CdpPage 复用：一次性事件等待（goto 等） */
  once(sessionId, method) {
    return this._client.once(sessionId, method);
  }

  /** 供 CdpBrowser 内部把 Runtime.exceptionThrown 转成 pageerror */
  emitSession(key, payload) {
    this._client.emitSession(key, payload);
  }

  /** 与 playwright 同签名：newContext({viewport, isMobile, hasTouch, locale, colorScheme}) */
  async newContext(options = {}) {
    const { targetId } = await this._send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this._send('Target.attachToTarget', { targetId, flatten: true });

    await this._send('Page.enable', {}, sessionId);
    await this._send('Runtime.enable', {}, sessionId);
    /* 页面未捕获异常 → pageerror（截图脚本据此提示人工复核） */
    this._client.on(`__cdp_event:${sessionId}:Runtime.exceptionThrown`, (params) => {
      const text = params?.exceptionDetails?.exception?.description
        || params?.exceptionDetails?.text
        || 'unknown page error';
      this._client.emitSession(`${sessionId}:pageerror`, new Error(String(text).split('\n')[0]));
    });

    const vp = options.viewport || { width: 1440, height: 900 };
    await this._send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: options.deviceScaleFactor || 1,
        mobile: !!options.isMobile,
        screenWidth: vp.width,
        screenHeight: vp.height,
      },
      sessionId,
    );
    if (options.hasTouch || options.isMobile) {
      await this._send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    }
    if (options.locale) {
      await this._send('Emulation.setLocaleOverride', { locale: options.locale }, sessionId).catch(() => {});
    }
    if (options.colorScheme) {
      await this._send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: options.colorScheme }],
      }, sessionId).catch(() => {});
    }
    return new CdpContext(this, targetId, sessionId, options);
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    try {
      this._client.close();
    } catch {
      /* 已断开 */
    }
    try {
      this._proc.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      fs.rmSync(this._userDataDir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响结果 */
    }
  }
}

/** 极简 CDP WebSocket 客户端：id → promise 关联 + 事件分发（含 flatten session） */
class CdpClient {
  constructor(ws) {
    this._ws = ws;
    this._seq = 0;
    this._pending = new Map();
    this._listeners = new Map();

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ''}`));
        else resolve(msg.result || {});
        return;
      }
      if (!msg.method) return;
      const sid = msg.sessionId || '';
      /* 原始事件：CdpBrowser 用它接 Runtime.exceptionThrown 并转成 pageerror */
      this._emit(`__cdp_event:${sid}:${msg.method}`, msg.params || {});
      /* 会话事件：CdpPage.on() / goto() 的等待点 */
      this._emit(`${sid}:${msg.method}`, msg.params || {});
    });
  }

  _emit(key, payload) {
    const set = this._listeners.get(key);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch {
        /* 监听器异常不影响协议流 */
      }
    }
  }

  /** 由 CdpPage.on() 使用：与普通事件同一张监听表 */
  emitSession(key, payload) {
    this._emit(key, payload);
  }

  /** 订阅一次性事件，返回 Promise（goto 等内部等待用） */
  once(sessionId, method) {
    return new Promise((resolve) => {
      const key = `${sessionId}:${method}`;
      const wrap = (payload) => {
        this.off(key, wrap);
        resolve(payload);
      };
      this.on(key, wrap);
    });
  }

  on(key, fn) {
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
  }

  off(key, fn) {
    this._listeners.get(key)?.delete(fn);
  }

  send(method, params = {}, sessionId = null) {
    const id = ++this._seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      try {
        this._ws.send(JSON.stringify(payload));
      } catch (err) {
        this._pending.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          reject(new Error(`CDP 超时（30s）：${method}`));
        }
      }, 30_000).unref?.();
    });
  }

  close() {
    try {
      this._ws.close();
    } catch {
      /* 已关闭 */
    }
    for (const [, { reject }] of this._pending) reject(new Error('CDP 连接已关闭'));
    this._pending.clear();
  }
}

/** 启动系统 Chromium 并建立浏览器级 CDP 连接 */
async function launchCdpBrowser(chromiumPath) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-docs-shots-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--window-size=1440,900',
    'about:blank',
  ];
  /* root / 容器内 Chromium 的 sandbox 常不可用；非 root 仍保留默认沙箱 */
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.unshift('--no-sandbox');

  const proc = spawn(chromiumPath, args, { stdio: 'ignore', detached: false });
  const startFailure = new Promise((_, reject) => {
    proc.once('error', (err) => reject(new Error(`无法启动 ${chromiumPath}：${err.message}`)));
    proc.once('exit', (code) => reject(new Error(`${chromiumPath} 提前退出（code ${code}）`)));
  });
  startFailure.catch(() => {}); // 正常运行时避免 unhandled rejection

  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const port = await Promise.race([
    waitUntil(
      () => {
        if (!fs.existsSync(portFile)) return null;
        const first = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
        return /^\d+$/.test(first) ? Number(first) : null;
      },
      20_000,
      100,
      '等待 DevToolsActivePort',
    ),
    startFailure,
  ]);

  const wsInfo = await waitUntil(
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!res.ok) return null;
      const json = await res.json();
      return json.webSocketDebuggerUrl ? json : null;
    },
    10_000,
    100,
    '连接 DevTools HTTP 端点',
  );

  if (typeof WebSocket !== 'function') {
    proc.kill('SIGTERM');
    throw new Error('当前 Node 没有内置 WebSocket（需要 Node ≥ 22）；请升级 Node 或安装 playwright');
  }
  const ws = new WebSocket(wsInfo.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('DevTools WebSocket 连接失败')), { once: true });
  });

  return new CdpBrowser(proc, new CdpClient(ws), userDataDir);
}

/** 按引擎创建 browser（playwright 或 CDP），对外接口一致 */
async function launchBrowser(engine) {
  if (engine.kind === 'playwright') {
    const browser = await engine.playwright.chromium.launch();
    return {
      browser,
      close: () => browser.close(),
    };
  }
  const browser = await launchCdpBrowser(engine.chromium);
  return { browser, close: () => browser.close() };
}

async function clickIf(page, selector, timeout = 5000) {
  try {
    const loc = page.locator(selector).first();
    if (await loc.count() === 0) return false;
    await loc.click({ timeout });
    return true;
  } catch {
    // 兜底：页面存在多组同选择器按钮（头/图表卡/底栏），.first() 可能点到不可见或被裁切的那组，
    // 导致视图切换静默失败、所有截图截成同一张（真实事故）。DOM click 能可靠触发 click handler。
    try {
      return await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.click();
        return true;
      }, selector);
    } catch {
      return false;
    }
  }
}

async function clickVisible(page, selector, timeout = 5000) {
  try {
    const loc = page.locator(`${selector}:visible`).first();
    if (await loc.count() === 0) return false;
    await loc.click({ timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * 生成截图函数。
 *
 * `name` 可以是字符串，也可以是 `{seq, name}`：后者**显式钉死编号**。
 * 为什么需要钉死：文档正文与 `docs-sync.manifest.json` 按 `<viewport>-<nn>-<name>.png`
 * 精确引用 24 个文件，一旦为了「先退出演示模式再截存储审查」而调整拍摄顺序，
 * 自增编号就会把 `desktop-10-log-view.png` 这类错位文件名写进仓库，docs:verify 立刻 120 项全红。
 *
 * 返回文件绝对路径；并**自动比对上一张**：字节完全相同就回调 onDuplicate 告警。
 * 为什么需要：某些步骤的选择器会在「界面尚未进入目标状态」时静默点空（可下钻标志还没置 1、
 * 列表尚未渲染出可勾选行），截图于是退化成上一张的副本 —— 肉眼不比对看不出来，
 * 2026-12-06 就发生过 05/06、10/11 两组字节相同而无人发现。这类静默必须当场喊出来。
 */
function makeShot(page, outDir, viewport, onDuplicate) {
  let auto = 0;
  let lastPath = null;
  return async (spec) => {
    const pinned = typeof spec === 'object' && spec !== null;
    const name = pinned ? spec.name : spec;
    const seq = pinned ? spec.seq : (auto += 1);
    /* 钉死编号时也要把自增游标推过它，避免后续未钉死步骤撞号 */
    if (pinned && spec.seq > auto) auto = spec.seq;
    const file = path.join(outDir, `${viewport}-${String(seq).padStart(2, '0')}-${name}.png`);
    await page.screenshot({ path: file, fullPage: false });
    process.stdout.write(`  ✓ ${path.basename(file)}\n`);
    if (lastPath) {
      try {
        if (fs.readFileSync(lastPath).equals(fs.readFileSync(file))) {
          const msg = `${path.basename(file)} 与上一张 ${path.basename(lastPath)} 字节完全相同 —— 该步骤很可能没真正切换状态`;
          process.stdout.write(`  ⚠ ${msg}\n`);
          onDuplicate?.(msg);
        }
      } catch {
        /* 读取失败不影响截图 */
      }
    }
    lastPath = file;
    return file;
  };
}

async function openTutorial(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const el = document.querySelector('#host-badge-text');
    return el && el.textContent && el.textContent.trim().length > 0;
  }, null, { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(900);
  const overlayOpen = await page.locator('#st-pt-tutorial-overlay.open').count();
  const bannerVisible = await page.locator('#tutorial-banner:not([hidden])').count();
  if (!overlayOpen && !bannerVisible) {
    await clickIf(page, '#btn-guide');
    await page.waitForTimeout(700);
  }
}

async function enterDemo(page, shot) {
  await clickIf(page, '.tut-goal[data-tutgoal="convert"]');
  await page.waitForTimeout(600);
  await shot('tutorial-step');
  await clickIf(page, '#tutorial-skip');
  await page.waitForTimeout(500);
  await shot('workbench-demo');
}

async function captureDesktop(browser, url, outDir) {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    colorScheme: 'light',
    acceptDownloads: true,
  });
  // 关掉首次加载自动弹出的更新日志弹窗（<dialog open>）：它会拦截教程/视图切换点击，
  // 而 clickIf 会静默吞掉失败，导致所有视图都截成同一张图（实测事故）。
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem('st-pack-transfer:settings', JSON.stringify({ showChangelogOnUpdate: false }));
    } catch { /* 隐私模式 */ }
  });
  const page = await ctx.newPage();
  const failures = [];
  const shot = makeShot(page, outDir, 'desktop', (msg) => failures.push(`duplicate-shot: ${msg}`));
  page.on('pageerror', (err) => failures.push(`pageerror: ${err.message}`));

  await openTutorial(page, url);
  await shot('tutorial-goal');
  await enterDemo(page, shot);

  // 导出区
  await clickIf(page, '#zone-tabs [data-zone="export"]');
  await page.waitForTimeout(450);
  await shot('export-area');

  // 扩展管理：先宿主页、再包内页，两张必须不同（页签真实值为 package，非 pack）
  await clickIf(page, '.view-switch-btn[data-wbview="extension"]');
  await page.waitForTimeout(500);
  await clickIf(page, '#extmgr-tabs [data-exttab="host"]');
  await page.waitForTimeout(450);
  await shot('extension-manager');
  await clickIf(page, '#extmgr-tabs [data-exttab="package"]');
  await page.waitForTimeout(450);
  /* 包内页签的「行」来自已载入的数据包（`.ext-pkg-row` 由 state.packages 渲染）。
     演示模式不加载真实包 ⇒ 0 行 ⇒ 旧写法勾不到任何东西，两张图字节完全相同（2026-12-06 实测）。
     改为打开「凭证/账号」页签：它是文字说明型面板，与包列表画面必然不同，且不需要真实数据。 */
  await clickIf(page, '#extmgr-tabs [data-exttab="cred"]');
  await page.waitForTimeout(500);
  await shot('extension-pack');

  // 迁移与备份
  await clickIf(page, '.view-switch-btn[data-wbview="transfer"]');
  await page.waitForTimeout(500);
  await shot('transfer-lan');
  await clickIf(page, '#transfer-tabs [data-transfer-tab="cloud"]');
  await page.waitForTimeout(450);
  await shot('transfer-cloud');
  await clickIf(page, '#cloud-provider-tabs [data-cloud-provider="webdav"]');
  await page.waitForTimeout(400);
  await shot('transfer-webdav');
  await clickIf(page, '.view-switch-btn[data-wbview="chart"]');
  await page.waitForTimeout(400);

  // 存储审查延后到「退出演示模式」之后（见下方说明）：
  // 演示模式走 demoStorageInspect，类目全部 canDrill:false 且宿主页签被禁用，
  // 第二张图无法与第一张区分（2026-12-06 实测：两图字节完全相同）。
  // 真实 provider 下 localStorage 有真实键，可下钻 ⇒ 两张必然不同。

  // 日志三态：0 收起 → 1 半展开任务队列 → 2 全展开日志/队列双页签
  await clickIf(page, '#workbench-progress'); // → half
  await page.waitForTimeout(450);
  await clickIf(page, '#workbench-progress'); // → full
  await page.waitForTimeout(450);
  await clickIf(page, '#log-tabs [data-logtab="log"]');
  await page.waitForTimeout(350);
  await shot({ seq: 12, name: 'log-view' });
  await clickIf(page, '#log-close'); // → closed
  await page.waitForTimeout(300);
  await clickIf(page, '#workbench-progress'); // → half
  await page.waitForTimeout(450);
  await shot({ seq: 13, name: 'task-queue' });
  await clickIf(page, '#log-close');
  await page.waitForTimeout(300);

  // 设置 / 更新日志
  // 2026-11-18 修复：演示模式下 actions.settings 是占位 toast（demoTutorialActions），
  // 设置面板根本打不开 ⇒ 14/15 两张只会截成主界面。先退出演示模式（恢复真实状态），
  // 再截真实设置页（含版本行 v0.6.0）与更新记录弹窗。
  await page.evaluate(() => document.getElementById('tutorial-banner-exit')?.click());
  await page.waitForTimeout(700);

  /* 存储审查（真实 provider，已退出演示模式）
     顺序刻意放在这里：演示模式下 `demoStorageInspect` 把每个类目写死 `canDrill:false`
     （教程=不写真实数据的轻量模式），且 `renderStorageInspector` 的
     `hostOnly = host && isWeb` 会禁用「宿主存储」页签 —— 也就是说演示态下
     第二张存储图**没有任何**可与第一张区分的真实状态（实测两图字节全同）。
     退出演示后走真实 `browserStorageProvider`：localStorage 里有真实键，分类行可下钻。 */
  await clickIf(page, '.view-switch-btn[data-wbview="chart"]');
  await page.waitForTimeout(400);
  await clickVisible(page, '#quota-head .quota-row');
  await page.waitForSelector('#storage-inspector-view:not([hidden])', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(650);
  await shot({ seq: 10, name: 'storage-inspector' });

  /* 第二张：等分类行真的可下钻再点，并用面包屑变化确认已进入（不靠固定等待猜时机）。 */
  await page.waitForFunction(() => {
    const row = document.querySelector('#si-list [data-si-key="localStorage"]');
    return !!row && row.dataset.siDrill === '1';
  }, null, { timeout: 6000 }).catch(() => {});
  const enteredStorage = await page.evaluate(() => {
    const row = document.querySelector('#si-list [data-si-key="localStorage"]');
    if (!row || row.dataset.siDrill !== '1') return false;
    row.click();
    return true;
  });
  if (enteredStorage) {
    await page.waitForFunction(() => /[›>]/.test(document.getElementById('si-breadcrumbs')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(450);
    process.stdout.write('  · storage-localstorage：已下钻 localStorage 明细（真实 provider）\n');
  } else {
    process.stdout.write('  ⚠ storage-localstorage：localStorage 分类不可下钻，第二张可能退化为副本\n');
  }
  await shot({ seq: 11, name: 'storage-localstorage' });
  await clickIf(page, '#si-close');
  await page.waitForTimeout(300);

  await clickIf(page, '#btn-settings');
  await page.waitForTimeout(650);
  await shot('settings');
  await clickIf(page, '#settings-version');
  await page.waitForTimeout(800);
  await shot('changelog');
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);

  await ctx.close();
  return failures;
}

async function captureMobile(browser, url, outDir) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    colorScheme: 'light',
    isMobile: true,
    hasTouch: true,
    acceptDownloads: true,
  });
  // 同桌面：关掉更新日志弹窗，避免拦截点击导致所有视图截成同一张图。
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem('st-pack-transfer:settings', JSON.stringify({ showChangelogOnUpdate: false }));
    } catch { /* 隐私模式 */ }
  });
  const page = await ctx.newPage();
  // 同桌面：关掉更新日志弹窗，避免拦截点击导致所有视图截成同一张图。
  const failures = [];
  const shot = makeShot(page, outDir, 'mobile', (msg) => failures.push(`duplicate-shot: ${msg}`));
  page.on('pageerror', (err) => failures.push(`pageerror: ${err.message}`));

  await openTutorial(page, url);
  await shot('tutorial-goal');
  await enterDemo(page, shot);

  await clickIf(page, '.view-switch-btn[data-wbview="extension"]');
  await page.waitForTimeout(500);
  await clickIf(page, '#extmgr-tabs [data-exttab="host"]');
  await page.waitForTimeout(450);
  await shot('extension-manager');
  await clickIf(page, '#extmgr-tabs [data-exttab="package"]');
  await page.waitForTimeout(450);
  /* 包内页签的「行」来自已载入的数据包（`.ext-pkg-row` 由 state.packages 渲染）。
     演示模式不加载真实包 ⇒ 0 行 ⇒ 旧写法勾不到任何东西，两张图字节完全相同（2026-12-06 实测）。
     改为打开「凭证/账号」页签：它是文字说明型面板，与包列表画面必然不同，且不需要真实数据。 */
  await clickIf(page, '#extmgr-tabs [data-exttab="cred"]');
  await page.waitForTimeout(500);
  await shot('extension-pack');

  await clickIf(page, '.view-switch-btn[data-wbview="transfer"]');
  await page.waitForTimeout(500);
  await shot('transfer');

  await clickIf(page, '.view-switch-btn[data-wbview="chart"]');
  await page.waitForTimeout(400);
  await clickIf(page, '#zone-tabs [data-zone="export"]');
  await page.waitForTimeout(400);
  await shot('export-area');

  // 手机日志三态：半展开任务队列 + 全展开日志
  await clickIf(page, '#workbench-progress');
  await page.waitForTimeout(450);
  await shot('task-queue');
  await clickIf(page, '#workbench-progress');
  await page.waitForTimeout(450);
  await clickIf(page, '#log-tabs [data-logtab="log"]');
  await page.waitForTimeout(350);
  await shot('log-view');
  await clickIf(page, '#log-close');
  await page.waitForTimeout(300);

  await ctx.close();
  return failures;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  /* 顺序不可颠倒（真实事故）：先确认「能不能产出」，再删「已经产出的」。
     缺 dist 或缺浏览器都必须在 rmSync 之前退出，否则已入库的 24 张会被清空。 */
  const dist = path.join(ROOT, 'dist', 'index.html');
  if (!fs.existsSync(dist)) {
    console.error('缺少 dist/index.html，请先运行 npm run build。输出目录未清理。');
    process.exit(1);
  }

  let engine;
  try {
    engine = detectEngine();
  } catch (err) {
    console.error(`文档截图前置检查失败：${err.message}`);
    process.exit(1);
  }
  process.stdout.write(`引擎：${engine.detail}\n`);

  const existing = fs.existsSync(args.out)
    ? fs.readdirSync(args.out).filter((name) => name.endsWith('.png')).length
    : 0;
  if (args.dryRun) {
    process.stdout.write(`--dry-run：不清理 ${args.out}（当前 ${existing} 张 png），不启动浏览器。\n`);
    process.stdout.write('前置检查通过：dist 存在、引擎可用。\n');
    return;
  }

  /* 原子替换（真实事故二次加固）：**先拍到临时目录**，全部成功后才替换正式目录。
     旧实现先 rmSync 再逐张拍，一旦中途超时/崩溃就只剩半套图（本会话实测：9 秒上限打断后
     只剩 10 张、14 张被删，必须从 git 逐个 blob 恢复）。临时目录方案让失败不留任何损伤。 */
  const staging = `${args.out}.staging`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  process.stdout.write(`输出目录保持原样（${existing} 张 png），本次先写到临时目录：${staging}\n`);

  const server = await startStaticServer({
    port: args.port,
    mounts: [{ prefix: '/ST-pack-transfer/', root: path.join(ROOT, 'dist') }],
  });
  const url = server.mounts[0].url;
  process.stdout.write(`文档截图：${url} → ${args.out}\n`);

  const launched = await launchBrowser(engine);
  const failures = [];
  try {
    if (args.only === 'all' || args.only === 'desktop') {
      failures.push(...await captureDesktop(launched.browser, url, staging));
    }
    if (args.only === 'all' || args.only === 'mobile') {
      failures.push(...await captureMobile(launched.browser, url, staging));
    }
  } catch (error) {
    /* 失败即放弃替换：正式目录里那套已入库的图保持完好（这是本方案的全部意义）。 */
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    await launched.close();
    await server.close();
  }

  const stagedFiles = fs.readdirSync(staging).filter((name) => name.endsWith('.png'));

  /* 少于「已有张数」视为不完整：宁可保留旧图并报错，也不要用半套图覆盖完整基线。 */
  if (existing > 0 && stagedFiles.length < existing) {
    fs.rmSync(staging, { recursive: true, force: true });
    console.error(
      `文档截图不完整：本次只产出 ${stagedFiles.length} 张，少于已有的 ${existing} 张。`
      + ' 正式目录未被改动，请排查超时 / 浏览器崩溃后重跑。',
    );
    process.exit(1);
  }

  /* 原子替换：先移走旧的，再把 staging 改名为正式目录。 */
  const backup = `${args.out}.old`;
  fs.rmSync(backup, { recursive: true, force: true });
  if (fs.existsSync(args.out)) fs.renameSync(args.out, backup);
  fs.renameSync(staging, args.out);
  fs.rmSync(backup, { recursive: true, force: true });

  const files = fs.readdirSync(args.out).filter((name) => name.endsWith('.png'));
  process.stdout.write(`\n完成：${files.length} 张截图（引擎 ${engine.kind}）\n`);
  if (failures.length) {
    process.stdout.write(`⚠ 页面错误 ${failures.length} 条（不阻断截图，但需人工复核）：\n`);
    for (const item of failures) process.stdout.write(`  - ${item}\n`);
  }
}

/* 只在直接执行时跑主流程；被 require（探针 / 单测）时只导出能力，不启动浏览器。 */
if (require.main === module) {
  main().catch((error) => {
    console.error('文档截图失败：', error);
    process.exit(1);
  });
}

module.exports = {
  detectEngine,
  findSystemChromium,
  findPlaywright,
  launchBrowser,
  launchCdpBrowser,
  splitVisiblePseudo,
  waitUntil,
  parseArgs,
  CHROMIUM_CANDIDATES,
};
