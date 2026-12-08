#!/usr/bin/env node
/**
 * 离线单文件 `file://` 实机校验（原生无头 CDP，零 Playwright、零新装包）。
 *
 * 为什么单列一个脚本：`tooling/ui-cdp-business-shots.cjs` 面向 http 静态服务下的业务流，
 * 而离线产物是**单文件自包含**形态，必须用 `file://` 协议直接加载才有意义
 * （matrix-testing-protocol.md 闸门三维度一第 2 项）。
 *
 * 断言（任一不为 0 即 exit 1）：
 *  - pageerror === 0
 *  - console.error === 0（排除注入故障，本脚本不注入，因此严格为 0）
 *  - missingKeyCount === 0（`[i18n] missing key: …` 计数）
 *  - scrollWidth - clientWidth <= 1（桌面 1440 / 手机 390 两个视口）
 *  - 首屏真实渲染出 `#app.app-container` 与 `#view-workbench`
 *  - 零网络请求泄漏到远端（离线自包含：除 file:// 外不得有 http(s) 请求）
 *
 * 用法：
 *   node tooling/offline-file-cdp-check.cjs [--file download/ST-pack-transfer-offline.html]
 * 退出码：全部通过 0，任一失败 1。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_FILE = path.join(REPO_ROOT, 'download', 'ST-pack-transfer-offline.html');

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

/**
 * 溢出归因：找出真正超出视口右边界的元素。
 *
 * 只报一个「doc 溢出 8px」等于让下一个人从零开始排查；
 * 把嫌疑节点的选择器、右边界与超出量一起打出来，才符合「读数可复核」纪律。
 */
const OVERFLOW_CULPRITS_SCRIPT = `(() => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    if (cs.position === 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const over = Math.round(r.right - vw);
    if (over <= 1) continue;
    const id = el.id ? '#' + el.id : '';
    const cls = el.className && typeof el.className === 'string'
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    out.push({ sel: (el.tagName.toLowerCase() + id + cls).slice(0, 90), over, right: Math.round(r.right), w: Math.round(r.width) });
  }
  /* 只留最外层的那几个：父级已经溢出的，子级多半是连带结果。 */
  return out.sort((a, b) => b.over - a.over).slice(0, 8);
})()`;

function parseArgs(argv) {
  const out = { file: DEFAULT_FILE, keepBrowser: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--file') out.file = path.resolve(argv[++i]);
    else if (argv[i] === '--keep-browser') out.keepBrowser = true;
  }
  return out;
}

const failures = [];
function check(name, ok, detail = '') {
  if (ok) process.stdout.write(`  ✓ ${name}\n`);
  else {
    failures.push({ name, detail });
    process.stdout.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`);
  }
}

/** 极简 CDP 客户端（Node 内置 WebSocket）。与 ui-cdp-business-shots.cjs 同一纪律。 */
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP 连接失败: ${e?.message || 'error'}`)), { once: true });
    });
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
      for (const fn of this.events.get(msg.method) || []) {
        try { fn(msg.params); } catch { /* 单监听器异常不影响其它 */ }
      }
    });
  }

  on(method, fn) {
    const list = this.events.get(method) || [];
    list.push(fn);
    this.events.set(method, list);
  }

  send(method, params = {}) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate failed';
      throw new Error(desc.split('\n')[0]);
    }
    return res.result?.value;
  }

  async close() {
    try { this.ws?.close(); } catch { /* 已关闭 */ }
  }
}

async function waitFor(cdp, expression, { timeoutMs = 15000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await cdp.eval(expression);
      if (last) return last;
    } catch (err) {
      last = String(err?.message || err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时: ${expression}（最后结果: ${JSON.stringify(last)}）`);
}

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* 继续找 */ }
  }
  throw new Error('未找到 Chromium / Chrome（禁止新装，请设置 CHROME_PATH）');
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (err) { reject(err); } });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('DevTools 端点超时')));
  });
}

async function waitForDevTools(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const info = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      if (info?.webSocketDebuggerUrl) return info;
    } catch (err) { lastErr = err; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`DevTools 未就绪: ${lastErr?.message || 'timeout'}`);
}

async function openTab(browserWs, url) {
  const httpBase = browserWs.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const target = await new Promise((resolve, reject) => {
    const req = http.request(`${httpBase}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`新建标签页失败: ${body.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.end();
  });
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  return cdp;
}

async function setViewport(cdp, { width, height }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width <= 480 });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.file)) throw new Error(`缺少离线产物: ${args.file}`);
  const sizeMb = (fs.statSync(args.file).size / 1024 / 1024).toFixed(2);
  const fileUrl = pathToFileURL(args.file).href;

  const chromium = findChromium();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-offline-'));
  const debugPort = 9800 + Math.floor(Math.random() * 180);

  process.stdout.write(`Chromium: ${chromium}\n产物: ${args.file} (${sizeMb} MB)\nURL: file:// 直载\n`);

  const child = spawn(chromium, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  let cdp = null;
  try {
    const info = await waitForDevTools(debugPort);
    cdp = await openTab(info.webSocketDebuggerUrl, 'about:blank');

    const pageErrors = [];
    const consoleErrors = [];
    const missingKeys = [];
    const remoteRequests = [];

    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (params.type === 'error') consoleErrors.push(text);
      if (params.type === 'warning' && /\[i18n\] missing key/i.test(text)) {
        missingKeys.push(text.replace(/^.*\[i18n\] missing key:\s*/i, '').trim());
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      pageErrors.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'exception');
    });
    /* 离线自包含校验：只允许 file:// / data: / blob:，任何 http(s) 请求都是「联网残留」。 */
    cdp.on('Network.requestWillBeSent', (params) => {
      const url = String(params?.request?.url || '');
      if (!url) return;
      if (/^(file|data|blob|chrome-extension|devtools):/i.test(url)) return;
      remoteRequests.push(url);
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');

    await setViewport(cdp, DESKTOP);
    await cdp.send('Page.navigate', { url: fileUrl });
    await waitFor(cdp, `!!document.querySelector('#app.app-container')`, { timeoutMs: 30000 });
    await waitFor(cdp, `!!document.querySelector('#view-workbench')`, { timeoutMs: 20000 });
    await new Promise((r) => setTimeout(r, 1200));

    process.stdout.write('\n[1/2] 离线 file:// 首屏与自包含\n');
    check('首屏渲染出 #app.app-container', true);
    check('工作台视图 #view-workbench 已挂载', true);
    const landed = await cdp.eval(`(() => ({
      hasStyle: !!document.querySelector('style'),
      scriptCount: document.querySelectorAll('script[src]').length,
      linkCount: document.querySelectorAll('link[rel="stylesheet"]').length,
      title: document.title || '',
    }))()`);
    check('单文件自包含（无外部 script src / stylesheet link）',
      landed.scriptCount === 0 && landed.linkCount === 0, JSON.stringify(landed));

    const desktopOverflow = await cdp.eval(`(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }))()`);
    const desktopCulprits = await cdp.eval(OVERFLOW_CULPRITS_SCRIPT);
    check('桌面 1440 无横向溢出',
      desktopOverflow.doc <= 1 && desktopOverflow.body <= 1, JSON.stringify(desktopOverflow));
    if (desktopOverflow.doc > 1 || desktopOverflow.body > 1) {
      process.stdout.write('  · 溢出归因（超出视口右边界的元素）:\n');
      for (const c of desktopCulprits || []) process.stdout.write(`    - ${c.sel} right=${c.right} w=${c.w} over=${c.over}px\n`);
    }

    process.stdout.write('\n[2/2] 手机 390 视口\n');
    await setViewport(cdp, PHONE);
    await new Promise((r) => setTimeout(r, 700));
    const phoneOverflow = await cdp.eval(`(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }))()`);
    check('手机 390 无横向溢出', phoneOverflow.doc <= 1 && phoneOverflow.body <= 1, JSON.stringify(phoneOverflow));

    process.stdout.write('\n========== 离线 file:// 硬断言 ==========\n');
    process.stdout.write(`pageerror       : ${pageErrors.length}\n`);
    process.stdout.write(`console.error   : ${consoleErrors.length}\n`);
    process.stdout.write(`missingKeyCount : ${missingKeys.length}\n`);
    process.stdout.write(`远端请求泄漏   : ${remoteRequests.length}\n`);
    for (const e of pageErrors.slice(0, 4)) process.stdout.write(`  · pageerror: ${String(e).slice(0, 200)}\n`);
    for (const e of consoleErrors.slice(0, 4)) process.stdout.write(`  · console: ${String(e).slice(0, 200)}\n`);
    for (const k of [...new Set(missingKeys)].slice(0, 8)) process.stdout.write(`  · 缺键: ${k}\n`);
    for (const u of remoteRequests.slice(0, 6)) process.stdout.write(`  · 远端: ${u.slice(0, 160)}\n`);

    check('pageerror === 0', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ').slice(0, 300));
    check('console.error === 0', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ').slice(0, 300));
    check('missingKeyCount === 0', missingKeys.length === 0, [...new Set(missingKeys)].slice(0, 6).join(', '));
    check('零远端网络请求（离线自包含）', remoteRequests.length === 0, remoteRequests.slice(0, 4).join(' | ').slice(0, 300));

    const outDir = path.join(REPO_ROOT, 'test-results', 'screenshots', 'offline');
    fs.mkdirSync(outDir, { recursive: true });
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, 'offline-phone-390.png'), Buffer.from(shot.data, 'base64'));
    await setViewport(cdp, DESKTOP);
    await new Promise((r) => setTimeout(r, 500));
    const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, 'offline-desktop-1440.png'), Buffer.from(shot2.data, 'base64'));

    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
      file: args.file,
      sizeMb,
      gateThree: {
        pageerror: pageErrors.length,
        consoleError: consoleErrors.length,
        missingKeyCount: missingKeys.length,
        remoteRequests: remoteRequests.length,
        overflowDesktop: desktopOverflow,
        overflowPhone: phoneOverflow,
        missingKeys: [...new Set(missingKeys)],
        pageErrors,
        consoleErrors,
        remoteRequestUrls: remoteRequests,
      },
      failures,
      generatedAt: new Date().toISOString(),
    }, null, 2));
    process.stdout.write(`\n截图与 report.json: ${outDir}\n`);
  } finally {
    try { await cdp?.close(); } catch { /* 已关闭 */ }
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
    await new Promise((r) => setTimeout(r, 250));
    if (!args.keepBrowser) {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    }
  }

  process.stdout.write('\n');
  if (failures.length) {
    process.stdout.write(`离线 file:// 校验失败：${failures.length} 项\n`);
    for (const f of failures) process.stdout.write(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}\n`);
    if (stderr) process.stdout.write(`\nChromium stderr（末尾）:\n${stderr.slice(-900)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('离线 file:// 校验全部通过（单文件自包含、零错误、零远端请求、零横向溢出）\n');
}

main().catch((err) => {
  process.stderr.write(`\n离线校验异常终止: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
