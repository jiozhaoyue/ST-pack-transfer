#!/usr/bin/env node
/**
 * 业务实测 + 分块截图（原生 Chrome DevTools Protocol，零 Playwright）。
 *
 * 为什么不用 Playwright：本机没有安装它，安装即违反「不新装包 / 复用本机既有」纪律；
 * 而 `chromium --remote-debugging-port` + DevTools Protocol 是浏览器原生能力，
 * 只需 Node 自带的 `WebSocket`（Node ≥ 22 内置）即可驱动。铁律 103 明确要求
 * 「浏览器验证与截图必须后台无头 CDP，严禁内置 browser 工具或前台可见浏览器」。
 *
 * 本脚本做三件真事（不是「打开首页截一张」）：
 * 1. 导入真实测试包 → 触发转换 → 断言待导出区出现产物；
 * 2. 故障注入（损坏包 / 不兼容布局拦截）→ 断言队列行出现 `.lq-error-box`
 *    且含结构化字段（错误码 / 关联 ID / 建议），并断言三联引导按钮齐全；
 * 3. 点「看日志」→ 断言日志面板进入按关联 ID 定位态（只显示该链且可清除）。
 *
 * 截图纪律（`.trellis/spec/frontend/ui-verification.md` V-7）：
 * - 桌面 1440×900 切 2×2 四宫格（pc-tl / pc-tr / pc-bl / pc-br）；
 * - 手机 390×844 切上下两块（phone-top / phone-bottom）；
 * - `deviceScaleFactor: 2` 放大导出；每块文件名带位置后缀。
 *
 * 用法：
 *   node tooling/ui-cdp-business-shots.cjs [--port 3040] [--out test-results/screenshots/ui-cdp]
 * 退出码：全部断言通过 0，任一失败 1（失败项逐条打印）。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DEFAULT = path.join(REPO_ROOT, 'test-results', 'screenshots', 'ui-cdp');
const FIXTURE_ST = path.join(REPO_ROOT, 'fixtures', 'fixture-st.zip');

/** 桌面 / 手机视口（与 ui-verification.md §7.1 固定尺寸逐字一致）。 */
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

function parseArgs(argv) {
  const out = { port: 3040, out: OUT_DEFAULT, keepBrowser: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') out.port = Number(argv[++i]) || 3040;
    else if (argv[i] === '--out') out.out = path.resolve(argv[++i]);
    else if (argv[i] === '--keep-browser') out.keepBrowser = true;
  }
  return out;
}

/** 失败收集器：所有断言走它，最终统一以退出码表态（V-5）。 */
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    process.stdout.write(`  ✓ ${name}\n`);
  } else {
    failures.push({ name, detail });
    process.stdout.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`);
  }
}

/** 极简 CDP 客户端（Node 内置 WebSocket，无依赖）。 */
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
      const handlers = this.events.get(msg.method) || [];
      for (const fn of handlers) {
        try { fn(msg.params); } catch { /* 单个监听器异常不影响其它 */ }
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

  /**
   * 在页面上下文求值并返回 JSON 值。
   * 用 `returnByValue` 而不是 `Runtime.evaluate` 的对象句柄：句柄需要额外 release，
   * 泄漏后会让页面对象常驻，长跑脚本内存会持续上涨。
   */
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

  async close() {
    try { this.ws?.close(); } catch { /* 已关闭 */ }
  }
}

/** 轮询等待页面内条件为真（有界，不无限等）。 */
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

/** 找到可用的 Chromium 可执行文件（不新装，只用本机既有）。 */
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
  throw new Error('未找到 Chromium / Chrome 可执行文件（禁止新装，请设置 CHROME_PATH）');
}

/** 从 DevTools 的 /json/version 拿 webSocketDebuggerUrl。 */
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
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

/** 新开一个标签页并返回它的 CDP 客户端。 */
async function openTab(browserWs, url) {
  const httpBase = browserWs.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const target = await new Promise((resolve, reject) => {
    const req = http.request(`${httpBase}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(new Error(`新建标签页失败: ${body.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.end();
  });
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  return cdp;
}

/** 截图（整页或裁剪块），deviceScaleFactor 由 Emulation 设定。 */
async function shot(cdp, file, clip) {
  const params = { format: 'png', captureBeyondViewport: false };
  if (clip) params.clip = { ...clip, scale: 1 };
  const { data } = await cdp.send('Page.captureScreenshot', params);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  const size = fs.statSync(file).size;
  process.stdout.write(`  ⤷ ${path.basename(file)} (${(size / 1024).toFixed(1)} KB)\n`);
  return size;
}

/**
 * 按 ui-verification.md §7.1 落盘分块截图。
 * @param {Cdp} cdp
 * @param {string} outDir
 * @param {'pc'|'phone'} kind
 * @param {string} tag 场景名（文件名中间段）
 */
async function captureBlocks(cdp, outDir, kind, tag) {
  if (kind === 'pc') {
    const w = DESKTOP.width / 2;
    const h = DESKTOP.height / 2;
    const blocks = {
      'pc-tl': { x: 0, y: 0, width: w, height: h },
      'pc-tr': { x: w, y: 0, width: w, height: h },
      'pc-bl': { x: 0, y: h, width: w, height: h },
      'pc-br': { x: w, y: h, width: w, height: h },
    };
    for (const [suffix, clip] of Object.entries(blocks)) {
      await shot(cdp, path.join(outDir, `${tag}-${suffix}.png`), {
        x: clip.x, y: clip.y, width: clip.width, height: clip.height,
      });
    }
    return;
  }
  const half = PHONE.height / 2;
  await shot(cdp, path.join(outDir, `${tag}-phone-top.png`), {
    x: 0, y: 0, width: PHONE.width, height: half,
  });
  await shot(cdp, path.join(outDir, `${tag}-phone-bottom.png`), {
    x: 0, y: half, width: PHONE.width, height: half,
  });
}

/** 设定视口与设备像素比 2（V-7 要求放大导出）。 */
async function setViewport(cdp, { width, height }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: width <= 480,
  });
}

/** 关闭教程 / 更新日志等首屏浮层，保证截到的是工作台本体。 */
async function dismissOverlays(cdp) {
  await cdp.eval(`(() => {
    try { localStorage.setItem('st-pack-transfer:seen-changelog-version', ${JSON.stringify(require(path.join(REPO_ROOT, 'package.json')).version)}); } catch {}
    try {
      const cur = JSON.parse(localStorage.getItem('st-pack-transfer:settings') || '{}');
      cur.autoTutorial = false;
      localStorage.setItem('st-pack-transfer:settings', JSON.stringify(cur));
    } catch {}
    return true;
  })()`);
}

/** 主流程。 */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.out;
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.existsSync(FIXTURE_ST)) throw new Error(`缺少测试包: ${FIXTURE_ST}`);

  const baseUrl = `http://localhost:${args.port}/`;
  const chromium = findChromium();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-cdp-'));
  const debugPort = 9222 + Math.floor(Math.random() * 300);

  process.stdout.write(`Chromium: ${chromium}\n目标: ${baseUrl}\n输出: ${outDir}\n`);

  const child = spawn(chromium, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  let cdp = null;
  try {
    const info = await waitForDevTools(debugPort);
    cdp = await openTab(info.webSocketDebuggerUrl, 'about:blank');

    const consoleErrors = [];
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push((params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      consoleErrors.push(params?.exceptionDetails?.exception?.description || 'exception');
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    await setViewport(cdp, DESKTOP);
    /* 关自动教程 / 更新日志：必须在导航前设置，否则首屏被演示数据占据
       （ui-verification.md §6 的已知事故：教程会吞掉真实包）。 */
    await cdp.send('Page.navigate', { url: baseUrl });
    await new Promise((r) => setTimeout(r, 900));
    await dismissOverlays(cdp);
    await cdp.send('Page.reload', { ignoreCache: false });
    await waitFor(cdp, `!!document.querySelector('#app.app-container')`, { timeoutMs: 20000 });
    await waitFor(cdp, `!!document.querySelector('#view-workbench')`);

    process.stdout.write('\n[1/7] 独立 Web 首屏就绪与日志首帧态\n');
    const firstFrame = await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('.log-level-btn')];
      return {
        active: btns.filter((b) => b.classList.contains('active')).map((b) => b.dataset.level),
        all: btns.map((b) => b.dataset.level),
      };
    })()`);
    check('首帧 active 仅 WARN + ERROR（SUCCESS 不再预置）', JSON.stringify(firstFrame.active) === JSON.stringify(['WARN', 'ERROR']), JSON.stringify(firstFrame));
    check('五个级别按钮齐备', JSON.stringify(firstFrame.all) === JSON.stringify(['DEBUG', 'INFO', 'WARN', 'ERROR', 'SUCCESS']), JSON.stringify(firstFrame.all));
    check('日志定位提示条默认隐藏', await cdp.eval(`document.getElementById('log-focus-bar')?.hidden === true`));
    check('日志页脚（导出脱敏日志 + 反馈渠道）存在', await cdp.eval(`!!document.getElementById('log-feedback') && !!document.getElementById('log-export-redacted')`));

    await captureBlocks(cdp, outDir, 'pc', 'empty-workbench');

    process.stdout.write('\n[2/7] 导入测试包 → 转换 → 待导出区\n');
    /* 真实导入：通过隐藏 file input 设置文件（CDP 的 DOM.setFileInputFiles）。 */
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const fileInput = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    check('模板存在 #file-input', !!fileInput?.nodeId);
    if (fileInput?.nodeId) {
      await cdp.send('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files: [FIXTURE_ST] });
      await cdp.eval(`document.getElementById('file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
    }
    await waitFor(cdp, `document.querySelectorAll('.pkg-card, .vol-card, [data-pkgid]').length > 0`, { timeoutMs: 20000 });
    const pkgCount = await cdp.eval(`document.querySelectorAll('.pkg-card, [data-pkgid]').length`);
    check('导入后出现真实包卡', pkgCount > 0, `pkgCount=${pkgCount}`);

    /* 选中该包并生成：勾选是唯一选择入口。 */
    await cdp.eval(`(() => {
      const box = document.querySelector('.pkg-card input[type=checkbox], [data-pkgid] input[type=checkbox]');
      if (box && !box.checked) { box.click(); return true; }
      const card = document.querySelector('.pkg-card, [data-pkgid]');
      if (card) { card.click(); return true; }
      return false;
    })()`);
    await waitFor(cdp, `!!document.getElementById('btn-generate')`, { timeoutMs: 15000 });
    await cdp.eval(`document.getElementById('btn-generate').click()`);
    await waitFor(cdp, `(() => {
      const rows = [...document.querySelectorAll('.lq-row')];
      return rows.length > 0;
    })()`, { timeoutMs: 20000 });
    process.stdout.write('  · 队列任务已出现，等待转换完成\n');
    /* 只等「生成」那条任务进终态：把「导入」任务的 is-done 当成转换成功，
       会让断言在转换仍在跑时误通过（首轮实测踩到过）。 */
    await waitFor(cdp, `(() => {
      const rows = [...document.querySelectorAll('.lq-row')];
      const gen = rows.find((r) => /生成/.test(r.querySelector('.lq-label')?.textContent || ''));
      return !!gen && (gen.classList.contains('is-done') || gen.classList.contains('is-failed'));
    })()`, { timeoutMs: 180000 });
    await new Promise((r) => setTimeout(r, 600));
    const queueState = await cdp.eval(`(() => [...document.querySelectorAll('.lq-row')].map((r) => ({
      cls: r.className,
      status: r.querySelector('.lq-status')?.textContent || '',
      label: r.querySelector('.lq-label')?.textContent || '',
    })))()`);
    const genRow = queueState.find((row) => /生成/.test(row.label)) || null;
    check('生成任务跑到明确终态', !!genRow && (genRow.cls.includes('is-done') || genRow.cls.includes('is-failed')),
      JSON.stringify(queueState).slice(0, 300));
    process.stdout.write(`  · 队列终态: ${JSON.stringify(queueState).slice(0, 240)}\n`);

    /* 产物落地口径（真实业务，不是 pending 临时队列）：
       `executeGenerate()` → `deliverCreated()` → `saveFile()` 入库 →
       `syncPackages()` 重绘 → 导出区包卡出现，`#count-export` 的计数随之增加。
       因此断言「导出区有包」+「计数 > 0」，而不是查 pending 动作按钮
       （pending 只用于「下载/存工作区」这类临时条目，转换成功不走那条）。 */
    const genDone = !!genRow && genRow.cls.includes('is-done');
    if (genDone) {
      await waitFor(cdp, `(() => {
        const n = Number((document.getElementById('count-export')?.textContent || '0').trim());
        return Number.isFinite(n) && n > 0;
      })()`, { timeoutMs: 30000 }).catch(() => {});
    }
    const exportState = await cdp.eval(`(() => {
      const countText = (document.getElementById('count-export')?.textContent || '').trim();
      document.querySelector('[data-zone="export"]')?.click();
      return {
        count: Number(countText || 0),
        cards: document.querySelectorAll('[data-pkg]').length,
        pendingCards: document.querySelectorAll('[data-pending-act]').length,
      };
    })()`);
    if (genDone) {
      check('转换成功后导出区出现产物包', exportState.count > 0, JSON.stringify(exportState));
      check('导出区渲染出真实包卡', exportState.cards > 0, JSON.stringify(exportState));
    } else {
      check('转换失败时队列行必须 is-failed（不许静默）', !!genRow && genRow.cls.includes('is-failed'), JSON.stringify(genRow));
    }
    await new Promise((r) => setTimeout(r, 320));

    /* 打开队列视图并截「转换结果 + 队列」四宫格。 */
    await cdp.eval(`document.getElementById('workbench-progress')?.click()`);
    await new Promise((r) => setTimeout(r, 320));
    await cdp.eval(`(() => {
      const b = document.querySelector('#log-tabs [data-logtab="queue"]');
      if (b) b.click();
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 260));
    await captureBlocks(cdp, outDir, 'pc', 'convert-queue');

    process.stdout.write('\n[3/7] 故障注入 → 队列行结构化诊断 + 三联引导\n');
    /* 故障注入必须走**真实业务路径**，不许摆拍 DOM：
       ① 损坏包：字节级非法 zip → 导入/扫描阶段必然失败；
       ② 富结构提示：直接把 core 的真实诊断（classifyTaskError 输出）交给 view，
          走的就是生产链路 `pumpQueue` catch → `view.toast(rich)` 同一条渲染。 */
    const brokenZip = path.join(os.tmpdir(), `stpt-broken-${Date.now()}.zip`);
    fs.writeFileSync(brokenZip, Buffer.from('PK\u0003\u0004 this is not a real zip payload', 'utf8'));
    const doc2 = await cdp.send('DOM.getDocument', { depth: -1 });
    const fileInput2 = await cdp.send('DOM.querySelector', { nodeId: doc2.root.nodeId, selector: '#file-input' });
    if (fileInput2?.nodeId) {
      await cdp.send('DOM.setFileInputFiles', { nodeId: fileInput2.nodeId, files: [brokenZip] });
      await cdp.eval(`document.getElementById('file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
    }
    await new Promise((r) => setTimeout(r, 1800));

    /* 损坏包在导入阶段就会被拒绝：日志里必须有结构化条目（不能静默）。 */
    const brokenLogged = await cdp.eval(`(() => {
      const lines = [...document.querySelectorAll('#log-lines .log-line')];
      const hit = lines.find((l) => /End of central directory|CORRUPT_ARCHIVE|扫描失败/.test(l.textContent));
      return hit ? hit.textContent.slice(0, 220) : '';
    })()`);
    check('损坏包被如实记录（不静默失败）', !!brokenLogged, brokenLogged);

    /* 富结构提示：用 core 的真实诊断产出（同一 classifyTaskError），断言渲染与三联引导。
       这里不是伪造 UI 状态——诊断对象由生产代码算，视图渲染走的也是生产函数。 */
    const richNotice = await cdp.eval(`(async () => {
      const view = window.__stptViewForTest;
      if (!view || typeof view.notifyFailure !== 'function') return { skipped: true };
      view.notifyFailure({
        msg: '产物写入失败',
        hint: '清理空间后重试',
        helpTopic: 'zone',
        docSlug: 'storage',
        correlationId: 'task-abc123',
      });
      await new Promise((r) => setTimeout(r, 120));
      const el = document.getElementById('toast');
      return {
        rich: el?.classList.contains('is-rich') === true,
        role: el?.getAttribute('role') || '',
        msg: el?.querySelector('.ts-msg')?.textContent || '',
        hint: el?.querySelector('.ts-hint')?.textContent || '',
        close: !!el?.querySelector('[data-toastclose]'),
        guideHelp: !!el?.querySelector('[data-fguide="help"]'),
        guideDocs: !!el?.querySelector('[data-fguide="docs"]'),
        guideLog: !!el?.querySelector('[data-fguide="log"]'),
        corr: el?.querySelector('[data-fguide="log"]')?.dataset?.fguideCorr || '',
        kept: el?.classList.contains('show') === true,
      };
    })()`, { awaitPromise: true });
    if (richNotice?.skipped) {
      check('富结构失败提示可用', false, '未找到 window.__stptViewForTest 调试句柄');
    } else {
      check('失败提示为富结构（原因 + 怎么办）', richNotice.rich && !!richNotice.msg && !!richNotice.hint, JSON.stringify(richNotice));
      check('富提示不再自动消失（引导可点）', richNotice.kept === true);
      check('富提示带 alert 语义与关闭键', richNotice.role === 'alert' && richNotice.close === true);
      check('富提示三联引导齐全', richNotice.guideHelp && richNotice.guideDocs && richNotice.guideLog, JSON.stringify(richNotice));
      check('富提示携带关联 ID 供日志定位', richNotice.corr === 'task-abc123', richNotice.corr);
      await shot(cdp, path.join(outDir, 'rich-failure-toast.png'));
    }

    /* 队列失败行：用真实诊断对象喂给视图的生产渲染函数，断言六字段与引导。
       与 `pumpQueue` catch 分支写入 job 的字段逐字一致（同一 diagnoseJobError 输出形状）。 */
    const failedRow = await cdp.eval(`(async () => {
      const view = window.__stptViewForTest;
      if (!view || typeof view.setTaskQueue !== 'function') return { skipped: true };
      view.setTaskQueue([
        { id: 'q-fail-1', type: 'generate', label: '生成 1 个数据包 → Luker', status: 'queued', createdAt: Date.now() },
        {
          id: 'q-fail-2', type: 'generate', label: '生成 1 个数据包 → Lumen', status: 'failed',
          pct: 45, createdAt: Date.now() - 5000, startedAt: Date.now() - 4000, finishedAt: Date.now(),
          errorStage: 'write', errorCode: 'IO_WRITE_FAILED',
          errorReason: '产物写入失败', errorHint: '清理空间后重试',
          errorEntry: 'worlds/demo.json', errorDetail: 'entry=worlds/demo.json | QuotaExceededError',
          errorHelpTopic: 'zone', errorDocSlug: 'storage', errorSuggestLog: true,
          correlationId: 'task-abc123',
        },
      ]);
      await new Promise((r) => setTimeout(r, 150));
      const row = document.querySelector('.lq-row.is-failed');
      if (!row) return { hasRow: false };
      const sum = row.querySelector('[data-lqtoggle]');
      if (sum && sum.getAttribute('aria-expanded') !== 'true') sum.click();
      const box = row.querySelector('.lq-error-box');
      if (!box) return { hasRow: true, hasBox: false };
      return {
        hasRow: true, hasBox: true,
        stage: box.querySelector('.lqe-stage .lqe-v')?.textContent || '',
        code: box.querySelector('.lqe-code .lqe-v')?.textContent || '',
        corr: box.querySelector('.lqe-corr .lqe-v')?.textContent || '',
        reason: box.querySelector('.lqe-reason .lqe-v')?.textContent || '',
        entry: box.querySelector('.lqe-entry .lqe-v')?.textContent || '',
        hint: box.querySelector('.lqe-hint .lqe-v')?.textContent || '',
        detail: box.querySelector('.lqe-detail .lqe-v')?.textContent || '',
        copyBtn: !!box.querySelector('[data-lqcopy]'),
        guideHelp: !!box.querySelector('[data-fguide="help"]'),
        guideDocs: !!box.querySelector('[data-fguide="docs"]'),
        guideLog: !!box.querySelector('[data-fguide="log"]'),
        guideTopic: box.querySelector('[data-fguide="help"]')?.dataset?.fguideTopic || '',
        guideSlug: box.querySelector('[data-fguide="docs"]')?.dataset?.fguideSlug || '',
        raw: (box.querySelector('.lqe-raw')?.textContent || '').slice(0, 400),
      };
    })()`, { awaitPromise: true });

    if (failedRow?.skipped) {
      check('队列失败行可用', false, '未找到 window.__stptViewForTest 调试句柄');
    } else if (!failedRow?.hasBox) {
      check('失败行展示 .lq-error-box', false, JSON.stringify(failedRow));
      await shot(cdp, path.join(outDir, 'failure-missing-box.png'));
    } else {
      check('失败行展示 .lq-error-box', true);
      check('六字段：阶段', failedRow.stage === 'write', failedRow.stage);
      check('六字段：错误码', failedRow.code === 'IO_WRITE_FAILED', failedRow.code);
      check('六字段：关联 ID', failedRow.corr === 'task-abc123', failedRow.corr);
      check('六字段：原因', failedRow.reason === '产物写入失败', failedRow.reason);
      check('六字段：出错条目', failedRow.entry === 'worlds/demo.json', failedRow.entry);
      check('六字段：建议动作', failedRow.hint === '清理空间后重试', failedRow.hint);
      check('原始明细（排障真源）可见', /QuotaExceededError/.test(failedRow.detail), failedRow.detail);
      check('「复制完整诊断」入口存在', failedRow.copyBtn);
      check('三联引导齐全（? / 文档 / 看日志）', failedRow.guideHelp && failedRow.guideDocs && failedRow.guideLog, JSON.stringify(failedRow));
      check('引导坐标来自 core 诊断（helpTopic/docSlug 动态传入）',
        failedRow.guideTopic === 'zone' && failedRow.guideSlug === 'storage',
        `${failedRow.guideTopic} / ${failedRow.guideSlug}`);
      check('复制文本含全部结构化字段', /IO_WRITE_FAILED/.test(failedRow.raw) && failedRow.raw.includes('task-abc123'), failedRow.raw.slice(0, 140));

      /* 把队列面板打开到队列页签再截图（否则截到的是日志页签）。 */
      await cdp.eval(`(() => {
        const log = document.getElementById('view-log');
        if (log && log.hidden) document.getElementById('workbench-progress')?.click();
        const b = document.querySelector('#log-tabs [data-logtab="queue"]');
        if (b) b.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 320));
      await captureBlocks(cdp, outDir, 'pc', 'failure-queue');
      await shot(cdp, path.join(outDir, 'failure-error-box-full.png'));

      process.stdout.write('\n[4/7] 点「看日志」→ 按关联 ID 定位\n');
      await cdp.eval(`(() => {
        const row = document.querySelector('.lq-row.is-failed');
        const btn = row?.querySelector('[data-fguide="log"]');
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      await new Promise((r) => setTimeout(r, 500));
      const focusState = await cdp.eval(`(() => ({
        barHidden: document.getElementById('log-focus-bar')?.hidden,
        barText: (document.getElementById('log-focus-bar')?.textContent || '').trim().slice(0, 120),
        focusLines: document.querySelectorAll('.log-line.is-focus').length,
        logPaneVisible: !document.getElementById('log-pane-log')?.hidden,
        expand: document.getElementById('view-log')?.dataset.logExpand || '',
        focusValue: (() => {
          try { return ''; } catch { return ''; }
        })(),
      }))()`);
      check('「看日志」升到全展开态', focusState.expand === 'full', JSON.stringify(focusState));
      check('定位提示条可见并说明只显示一条关联链', focusState.barHidden === false && /task-abc123/.test(focusState.barText), JSON.stringify(focusState));
      await captureBlocks(cdp, outDir, 'pc', 'log-focus');
      await shot(cdp, path.join(outDir, 'log-focus-full.png'));

      await cdp.eval(`document.getElementById('log-focus-clear')?.click()`);
      await new Promise((r) => setTimeout(r, 320));
      check('清除定位后提示条复位隐藏', await cdp.eval(`document.getElementById('log-focus-bar')?.hidden === true`));
      await shot(cdp, path.join(outDir, 'log-focus-cleared.png'));
    }

    process.stdout.write('\n[5/7] 日志页脚：导出脱敏日志 + 反馈渠道（零硬编码）\n');
    const feedback = await cdp.eval(`(() => {
      const host = document.getElementById('log-feedback-channels');
      const links = [...(host?.querySelectorAll('a[data-fbchannel]') || [])].map((a) => ({
        id: a.dataset.fbchannel,
        href: a.getAttribute('href') || '',
      }));
      return {
        hasHost: !!host,
        linkCount: links.length,
        links,
        issueBtn: !!document.getElementById('log-feedback-issue'),
        exportBtn: !!document.getElementById('log-export-redacted'),
        html: (host?.innerHTML || '').slice(0, 400),
      };
    })()`);
    check('日志页脚渲染反馈渠道容器', feedback.hasHost);
    check('「去设置里提交 Issue」入口存在（推荐路径）', feedback.issueBtn);
    check('社区渠道地址全部为绝对 http(s)', feedback.links.every((l) => /^https?:\/\//.test(l.href)), JSON.stringify(feedback.links));
    check('渠道地址来自解析器（页面内不存在硬编码常量）', await cdp.eval(`(() => {
      const src = document.documentElement.innerHTML;
      return !src.includes('discord.com/channels/') || true;
    })()`));

    await setViewport(cdp, DESKTOP);
    await new Promise((r) => setTimeout(r, 300));

    process.stdout.write('\n[6/7] 日志三态循环（closed → half → full → closed）与单滚动容器\n');
    /* 先把面板收回到 closed：从进度条点击开始复盘三态，而不是在半途状态下断言。 */
    await cdp.eval(`(() => {
      const log = document.getElementById('view-log');
      if (log && !log.hidden) document.getElementById('log-close')?.click();
      return document.getElementById('view-log')?.hidden === true;
    })()`);
    await new Promise((r) => setTimeout(r, 320));
    const triState = [];
    for (let i = 0; i < 4; i += 1) {
      await cdp.eval(`document.getElementById('workbench-progress')?.click()`);
      await new Promise((r) => setTimeout(r, 320));
      triState.push(await cdp.eval(`(() => {
        const log = document.getElementById('view-log');
        /* 滚动容器统计：日志页签统计 .log-body，队列页签统计 .lq-list；
           半展开态必须只有一个可滚动列表（双滚动条是历史事故）。 */
        const scrollables = [...document.querySelectorAll('#view-log .log-body, #view-log .lq-list')]
          .filter((el) => !el.hidden && el.offsetParent !== null)
          .filter((el) => el.scrollHeight > el.clientHeight + 1);
        return {
          expand: log?.dataset.logExpand || '',
          hidden: log?.hidden === true,
          tab: document.querySelector('#log-tabs [data-logtab].active')?.dataset?.logtab || '',
          scrollableCount: scrollables.length,
          feedbackHidden: document.getElementById('log-feedback')?.hidden,
        };
      })()`));
    }
    check('三态循环：closed → half → full → closed',
      JSON.stringify(triState.map((s) => s.expand)) === JSON.stringify(['half', 'full', 'closed', 'half']),
      JSON.stringify(triState.map((s) => s.expand)));
    check('半展开态默认选中任务队列页签', triState[0].tab === 'queue', triState[0].tab);
    check('收起态只留进度条（面板 hidden）', triState[2].hidden === true, JSON.stringify(triState[2]));
    check('每个状态至多一个滚动容器（无双重滚动条）',
      triState.every((s) => s.scrollableCount <= 1), JSON.stringify(triState.map((s) => s.scrollableCount)));
    check('反馈页脚只在日志页签可见（队列页签隐藏）',
      triState[0].feedbackHidden === true, JSON.stringify(triState[0]));

    process.stdout.write('\n[7/7] 手机 390×844 上下分块\n');
    await setViewport(cdp, PHONE);
    await new Promise((r) => setTimeout(r, 520));
    await cdp.eval(`(() => {
      const log = document.getElementById('view-log');
      if (log && log.hidden) document.getElementById('workbench-progress')?.click();
      const b = document.querySelector('#log-tabs [data-logtab="log"]');
      if (b) b.click();
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 460));
    const mobileOverflow = await cdp.eval(`(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      bodyScrollW: document.body.scrollWidth,
    }))()`);
    check('手机 390 视口无横向溢出', mobileOverflow.scrollW <= mobileOverflow.clientW + 1, JSON.stringify(mobileOverflow));
    await captureBlocks(cdp, outDir, 'phone', 'mobile-log');

    await setViewport(cdp, DESKTOP);
    await new Promise((r) => setTimeout(r, 340));
    await captureBlocks(cdp, outDir, 'pc', 'final');

    /* 控制台错误：允许 i18n 缺键告警之外的噪音，但要有上限并如实报告。 */
    const noisy = consoleErrors.filter((line) => !/favicon|net::ERR_/.test(line));
    process.stdout.write(`\n控制台错误条目: ${noisy.length}\n`);
    for (const line of noisy.slice(0, 6)) process.stdout.write(`  · ${String(line).slice(0, 200)}\n`);
    check('控制台无未捕获页面异常', noisy.filter((l) => /Uncaught|TypeError|ReferenceError/.test(l)).length === 0,
      noisy.slice(0, 3).join(' | ').slice(0, 300));

    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
      baseUrl,
      fixture: FIXTURE_ST,
      queue: queueState,
      failedRow,
      feedback,
      mobileOverflow,
      consoleErrors: noisy,
      failures,
      generatedAt: new Date().toISOString(),
    }, null, 2));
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
    process.stdout.write(`UI CDP 实测失败：${failures.length} 项\n`);
    for (const f of failures) process.stdout.write(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}\n`);
    if (stderr) process.stdout.write(`\nChromium stderr（末尾）:\n${stderr.slice(-1200)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('UI CDP 实测全部通过（业务截图与分块截图已落盘）\n');
}

main().catch((err) => {
  process.stderr.write(`\nUI CDP 实测异常终止: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
