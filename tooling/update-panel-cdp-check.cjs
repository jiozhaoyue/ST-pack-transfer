#!/usr/bin/env node
/**
 * 更新中心面板实机校验（原生无头 CDP）。
 *
 * ## 为什么必须单独有这条探针
 *
 * 2026-12-09 用户实机报了两个 bug，而当时 **2513 项单测全绿**：
 * 1. 切「本地 Git ↔ 云 Git」后，上方内容被吞、拉不回来；
 * 2. 切换后只剩旧提交，最新的划上去了回不去。
 *
 * 根因都是 DOM 运行时行为（分页游标 / 滚动位置 / 弹性子项收缩），
 * 纯函数单测在结构上不可能发现。本探针在真实浏览器里**真的点那两个 tab**，
 * 再量列表滚动位置与首行 sha，才能证明修复有效。
 *
 * ## 断言
 *  - 面板能打开，`#upd-block-host` 与 `#upd-ring` 存在
 *  - 三档通道选项齐全（正式 / 预览 / 开发）
 *  - 切到云再切回本地：列表首行 sha 必须回到「最新的那条」，scrollTop 归零
 *  - 切源后上方更新区块仍然可见（未被压缩吞掉）
 *  - pageerror === 0
 *
 * 用法：node tooling/update-panel-cdp-check.cjs --port 3040
 * 退出码：全过 0，任一失败 1。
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

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') out.port = Number(argv[++i]) || DEFAULT_PORT;
  }
  return out;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
  });
}

async function waitForDevtools(port, deadlineMs = 20000) {
  const start = Date.now();
  for (;;) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`);
      if (Array.isArray(list) && list.length) return list;
    } catch { /* 还没起来 */ }
    if (Date.now() - start > deadlineMs) throw new Error('等待 CDP 端点超时');
    await new Promise((r) => setTimeout(r, 300));
  }
}

function createSession(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const events = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
        return;
      }
      if (msg.method) events.push(msg);
    });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 错误')));
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = ++seq;
          return new Promise((res, rej) => {
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`CDP 超时: ${method}`));
              }
            }, 30000);
          });
        },
        events,
        close() { try { ws.close(); } catch { /* 已关 */ } },
      });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = `http://127.0.0.1:${args.port}/`;

  /* 复用已跑的服务：先探活；没起就自己拉一个，结束时清掉。 */
  let ownServer = null;
  try {
    await fetchJson(`http://127.0.0.1:${args.port}/json/version`).catch(() => null);
    const probe = await new Promise((resolve) => {
      const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false));
      req.setTimeout(5000, () => { req.destroy(); resolve(false); });
    });
    if (!probe) {
      const dist = path.join(REPO_ROOT, 'dist');
      if (!fs.existsSync(path.join(dist, 'index.html'))) {
        throw new Error('dist/index.html 不存在，请先 npm run build');
      }
      ownServer = spawn('python3', ['-m', 'http.server', String(args.port), '--bind', '127.0.0.1', '--directory', dist], {
        stdio: 'ignore', detached: true,
      });
      await sleep(1500);
    }
  } catch { /* 忽略探活异常，后面 navigate 会失败并报出来 */ }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-upd-cdp-'));
  const chromium = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
  const child = spawn(chromium, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${DESKTOP.width},${DESKTOP.height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let wsEndpoint = '';
  child.stderr.on('data', (buf) => {
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(buf));
    if (m) wsEndpoint = m[1];
  });

  const start = Date.now();
  while (!wsEndpoint) {
    if (Date.now() - start > 20000) throw new Error('Chromium 未输出 DevTools 端点');
    await sleep(200);
  }

  const browserPort = new URL(wsEndpoint).port;
  const targets = await waitForDevtools(browserPort);
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const session = await createSession(pageTarget.webSocketDebuggerUrl);

  const pageErrors = [];
  session.events.length = 0;

  await session.send('Runtime.enable');
  await session.send('Page.enable');
  await session.send('Log.enable');
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: DESKTOP.width, height: DESKTOP.height, deviceScaleFactor: 1, mobile: false,
  });

  await session.send('Page.navigate', { url });
  await sleep(3500);

  /* 收集 page 级错误。 */
  for (const ev of session.events) {
    if (ev.method === 'Runtime.exceptionThrown') {
      pageErrors.push(ev.params?.exceptionDetails?.text || 'exception');
    }
  }

  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  /* ── 1. 打开设置视图 → 点版本按钮打开更新面板 ──
     真实入口链：`#btn-settings` 点击（workbench-view.js:8706 绑定）
     → `actions.settings()` → index.js `openSettings()` → `view.openSettingsView()`
     → 该函数内部才给 `#settings-version` 绑 `onclick`。
     直接改 hidden 属性或绕过这一步会导致按钮存在但无响应 —— 探针必须走真实链路。 */
  const openResult = await session.send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      /* 若首次打开正处于教程浮层，先跳过浮层再点右上角设置（仍在演示态，验证 settings 只读放行）。 */
      const tutOverlay = document.getElementById('st-pt-tutorial-overlay');
      if (tutOverlay && tutOverlay.classList.contains('open')) {
        document.getElementById('tutorial-skip')?.click();
        await sleep(250);
      }
      const settingsBtn = document.getElementById('btn-settings');
      if (!settingsBtn) return 'no-settings-entry';
      settingsBtn.click();
      await sleep(900);
      const viewSettings = document.getElementById('view-settings');
      const settingsBody = document.getElementById('settings-body');
      if (!viewSettings || viewSettings.hidden || !settingsBody || settingsBody.innerHTML.length === 0) {
        return 'settings-not-opened';
      }
      const btn = document.getElementById('settings-version');
      if (!btn) return 'settings-opened-no-version';
      if (typeof btn.onclick !== 'function') return 'version-no-onclick';
      btn.click();
      await sleep(400);
      return 'clicked-version';
    })()`,
    returnByValue: true,
    awaitPromise: true,
  });
  await sleep(1500);

  const panelState = await session.send('Runtime.evaluate', {
    expression: `(() => {
      const host = document.getElementById('upd-block-host');
      const ring = document.getElementById('upd-ring');
      const list = document.getElementById('changelog-list-container');
      const firstSha = list && list.firstElementChild
        ? (list.firstElementChild.querySelector('.changelog-sha') || {}).textContent || ''
        : '';
      return {
        hasHost: !!host,
        hasRing: !!ring,
        ringOptions: ring ? (ring.options ? Array.from(ring.options).map(o => o.value) : Array.from(ring.querySelectorAll('[data-upd-ring]')).map(b => b.dataset.updRing)) : [],
        hasList: !!list,
        firstSha: String(firstSha).trim(),
        scrollTop: list ? list.scrollTop : -1,
      };
    })()`,
    returnByValue: true,
  });

  const st = panelState?.result?.value || {};
  const openVal = openResult?.result?.value;
  /* 入口失败时把真实 DOM 现场打出来，避免「只报一句失败」让下一个人从零重查。 */
  if (openVal !== 'clicked-version') {
    const diag = await session.send('Runtime.evaluate', {
      expression: `(() => ({
        url: location.href,
        hasApp: !!document.querySelector('#app.app-container'),
        viewSettings: !!document.getElementById('view-settings'),
        viewSettingsHidden: (document.getElementById('view-settings') || {}).hidden,
        versionBtn: !!document.getElementById('settings-version'),
        dataActionBtns: document.querySelectorAll('[data-action]').length,
        bodyChildren: document.body.children.length,
        appHTMLLen: (document.getElementById('app') || {}).innerHTML?.length || 0,
      }))()`,
      returnByValue: true,
    });
    console.log('  [诊断] 入口未命中，DOM 现场：', JSON.stringify(diag?.result?.value || {}));
  }
  check('面板入口可点击', openVal === 'clicked-version', String(openVal || ''));
  check('更新区块存在 (#upd-block-host)', st.hasHost === true);
  check('通道选择器存在 (#upd-ring)', st.hasRing === true);
  check('三档通道齐全', JSON.stringify(st.ringOptions) === JSON.stringify(['release', 'prerelease', 'dev']), JSON.stringify(st.ringOptions));
  check('提交列表存在', st.hasList === true);

  const localFirstSha = st.firstSha;

  /* ── 2. 切到云 Git，再切回本地 Git ── */
  const switchTo = async (source) => {
    await session.send('Runtime.evaluate', {
      expression: `(() => {
        const btn = document.querySelector('[data-cl-source="${source}"]');
        if (btn) { btn.click(); return true; }
        return false;
      })()`,
      returnByValue: true,
    });
    await sleep(2500);
  };

  await switchTo('cloud');
  const afterCloud = await session.send('Runtime.evaluate', {
    expression: `(() => {
      const list = document.getElementById('changelog-list-container');
      const host = document.getElementById('upd-block-host');
      const rect = host ? host.getBoundingClientRect() : null;
      return {
        scrollTop: list ? list.scrollTop : -1,
        hostHeight: rect ? Math.round(rect.height) : 0,
        hostVisible: !!(host && rect && rect.height > 0 && rect.bottom > 0),
      };
    })()`,
    returnByValue: true,
  });

  await switchTo('local');
  const afterBack = await session.send('Runtime.evaluate', {
    expression: `(() => {
      const list = document.getElementById('changelog-list-container');
      const host = document.getElementById('upd-block-host');
      const rect = host ? host.getBoundingClientRect() : null;
      const firstEl = list ? list.firstElementChild : null;
      const shaEl = firstEl ? firstEl.querySelector('.changelog-sha') : null;
      return {
        scrollTop: list ? list.scrollTop : -1,
        firstSha: shaEl ? String(shaEl.textContent).trim() : '',
        hostHeight: rect ? Math.round(rect.height) : 0,
        hostVisible: !!(host && rect && rect.height > 0 && rect.bottom > 0),
        rowCount: list ? list.children.length : 0,
      };
    })()`,
    returnByValue: true,
  });

  const cloudVal = afterCloud?.result?.value || {};
  const backVal = afterBack?.result?.value || {};

  check('切到云后更新区块仍可见（未被吞掉）', cloudVal.hostVisible === true, `height=${cloudVal.hostHeight}`);
  check('切到云后列表滚动归零', Number(cloudVal.scrollTop) === 0, `scrollTop=${cloudVal.scrollTop}`);
  check('切回本地后更新区块仍可见', backVal.hostVisible === true, `height=${backVal.hostHeight}`);
  check('切回本地后列表滚动归零（最新的拉得回来）', Number(backVal.scrollTop) === 0, `scrollTop=${backVal.scrollTop}`);
  check('切回本地后首行仍是最新提交', !!backVal.firstSha && backVal.firstSha === localFirstSha, `${backVal.firstSha} vs ${localFirstSha}`);
  check('切回本地后列表有内容', Number(backVal.rowCount) > 0, `rows=${backVal.rowCount}`);
  check('无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));

  try {
    const shot = await session.send('Page.captureScreenshot', { format: 'png' });
    if (shot && shot.data) {
      fs.writeFileSync('/tmp/update-panel-cdp.png', Buffer.from(shot.data, 'base64'));
    }
  } catch { /* 截图失败不影响探针主判定 */ }

  session.close();
  try { child.kill('SIGKILL'); } catch { /* 已退 */ }
  if (ownServer) { try { process.kill(-ownServer.pid, 'SIGKILL'); } catch { /* 已退 */ } }
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n========== 更新面板 CDP 校验 ==========`);
  console.log(`通过 ${results.length - failed.length} / ${results.length}`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(`  - ${f.name} ${f.detail}`);
    process.exit(1);
  }
  console.log('更新面板实机校验全部通过（切源不吞内容、滚动归零、首行最新）');
  process.exit(0);
}

main().catch((err) => {
  console.error('更新面板校验失败：', err?.message || err);
  process.exit(1);
});
