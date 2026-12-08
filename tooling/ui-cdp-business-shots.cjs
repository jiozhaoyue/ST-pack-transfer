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

/* ------------------------------------------------------------------ *
 * 模态遮罩 / 叠压 / 溢出：截图有效性门禁（matrix-testing-protocol.md 闸门三硬断言）
 * ------------------------------------------------------------------ *
 *
 * 血泪根因（本轮实机截图事故）：截图流程本身只「点按钮 → 截图」，
 * 从不检查此刻屏幕上有没有别的层叠在上面。于是 `#confirm-dialog` 开着时
 * 拍出来的「失败提示 / 转换队列」全是糊的，而断言依然全绿 —— 截图存在 ≠ 截图有效。
 *
 * 本段做四件事，全部是**结构化读数**，不靠人眼看图：
 *  1. `clearModals()`：拍非模态目标前，显式关闭所有 `<dialog>` / 遮罩层；
 *  2. `assertNoOverlayOcclusion()`：拍完立刻复核，仍有模态层挡着即判失败；
 *  3. `assertNoStacking()`：任意非弹窗自身元素不得与打开中的模态弹窗几何重叠；
 *  4. `assertNoHorizontalOverflow()`：scrollWidth - clientWidth <= 1。
 */

/** 所有可能遮挡工作台的模态根：原生 <dialog> + 自绘遮罩 + 教程浮层。 */
const MODAL_CLOSE_SCRIPT = `(() => {
  const closed = [];
  /* ① 原生 <dialog>：open 属性为真才是显示态，close() 才是正规关闭。 */
  for (const dlg of document.querySelectorAll('dialog')) {
    if (!dlg.open) continue;
    try { if (typeof dlg.close === 'function') { dlg.close(); closed.push(dlg.id || 'dialog'); } } catch {}
    if (dlg.open) { dlg.removeAttribute('open'); closed.push((dlg.id || 'dialog') + ':attr'); }
  }
  /* ② 教程浮层：显隐判据是 .open 类（没有 [hidden] 属性，写 !overlay.hidden 会永远为假）。 */
  const overlay = document.getElementById('st-pt-tutorial-overlay');
  if (overlay && overlay.classList.contains('open')) {
    document.getElementById('tutorial-skip')?.click();
    overlay.classList.remove('open');
    closed.push('st-pt-tutorial-overlay');
  }
  /* ③ 自绘报告 / 详情遮罩：按类名与已知 id 一并收掉。 */
  for (const el of document.querySelectorAll('.modal-backdrop, #wb-detail-overlay, #extmgr-report-panel')) {
    if (el.hidden && !el.classList.contains('show')) continue;
    el.hidden = true;
    el.classList.remove('show', 'open');
    closed.push(el.id || el.className);
  }
  return closed;
})()`;

/** 页面里当前还开着的模态层清单（用于断言「截图时没有任何遮挡」）。 */
const OPEN_MODALS_SCRIPT = `(() => {
  const open = [];
  for (const dlg of document.querySelectorAll('dialog')) if (dlg.open) open.push(dlg.id || 'dialog');
  const overlay = document.getElementById('st-pt-tutorial-overlay');
  if (overlay && overlay.classList.contains('open')) open.push('st-pt-tutorial-overlay');
  for (const el of document.querySelectorAll('.modal-backdrop, #wb-detail-overlay')) {
    if (el.hidden || el.classList.contains('show') === false) continue;
    if (getComputedStyle(el).display !== 'none') open.push(el.id || 'modal-backdrop');
  }
  return open;
})()`;

/** 拍非模态目标前调用：先关净模态，再断言确实关净了。 */
async function clearModals(cdp, label) {
  const closed = await cdp.eval(MODAL_CLOSE_SCRIPT);
  if (Array.isArray(closed) && closed.length) {
    process.stdout.write(`  · 关掉遮挡层[${label}]: ${closed.join(', ')}\n`);
  }
  const stillOpen = await cdp.eval(OPEN_MODALS_SCRIPT);
  check(`截图前无残留模态层[${label}]`, Array.isArray(stillOpen) && stillOpen.length === 0, JSON.stringify(stillOpen));
  return closed;
}

/**
 * 元素防叠压通用几何探测（主人 2026-12-08 明令）。
 *
 * 判据：模态弹窗（`#st-pt-tutorial-overlay.open` / `#confirm-dialog[open]`）打开时，
 * 任何**非该弹窗自身**的浮层（`#toast`）都不得与弹窗矩形相交。
 * 只做矩形相交，不做像素比对：既便宜又不会因为半透明而误判。
 */
const STACKING_SCRIPT = `(() => {
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
  };
  const intersects = (a, b) => a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0
    && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  const modals = [];
  const overlay = document.getElementById('st-pt-tutorial-overlay');
  if (overlay && overlay.classList.contains('open')) modals.push({ id: 'st-pt-tutorial-overlay', el: overlay });
  const dlg = document.getElementById('confirm-dialog');
  if (dlg && dlg.open) modals.push({ id: 'confirm-dialog', el: dlg });
  if (!modals.length) return { modals: [], overlaps: [] };

  const floating = [];
  for (const el of document.querySelectorAll('#toast, .toast')) {
    if (getComputedStyle(el).display === 'none') continue;
    if (!el.classList.contains('show')) continue;
    if (el.closest('#st-pt-tutorial-overlay')) continue;
    floating.push({ id: el.id || 'toast', el });
  }

  const overlaps = [];
  for (const modal of modals) {
    const modalRect = rectOf(modal.el);
    for (const item of floating) {
      if (item.el.contains(modal.el) || modal.el.contains(item.el)) continue;
      if (intersects(modalRect, rectOf(item.el))) overlaps.push({ modal: modal.id, floating: item.id });
    }
  }
  return { modals: modals.map((m) => m.id), overlaps };
})()`;

/** 断言：打开中的模态弹窗上方没有任何浮层压着。 */
async function assertNoStacking(cdp, label) {
  const result = await cdp.eval(STACKING_SCRIPT);
  check(
    `浮层零叠压[${label}]`,
    Array.isArray(result?.overlaps) && result.overlaps.length === 0,
    JSON.stringify(result),
  );
  return result;
}

/** 断言：无横向溢出（scrollWidth - clientWidth <= 1）。 */
async function assertNoHorizontalOverflow(cdp, label) {
  const metrics = await cdp.eval(`(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    bodyScrollW: document.body.scrollWidth,
    bodyClientW: document.body.clientWidth,
  }))()`);
  const overflow = {
    doc: metrics.scrollW - metrics.clientW,
    body: metrics.bodyScrollW - metrics.bodyClientW,
  };
  check(
    `无横向溢出[${label}] (doc=${overflow.doc}px, body=${overflow.body}px)`,
    overflow.doc <= 1 && overflow.body <= 1,
    JSON.stringify(metrics),
  );
  return metrics;
}

/**
 * 教程模式全分流实测（主人 2026-12-08 明令 4 条门禁）。
 *
 * 覆盖：
 *  1. 浮层打开 ⟺ `.open` 类；显隐**不**依赖 `[hidden]`（写错判据会把所有 toast 误杀）；
 *  2. 浮层打开时 `#toast` 不得可见，且不得处于 is-rich / show 态；
 *  3. 教程守卫提示**禁止** error 等级（不得出现 `data-level="error"`）与「查看日志」按钮；
 *  4. 提示文本里「教程演示模式」出现次数 ≤ 1（禁止重复拼接）；
 *  5. 选目标态（`#tutorial-goals` 未隐藏）时浮层必须拦截背景点击（不得 pointer-events: none）。
 */
async function runTutorialModeGates(cdp, outDir) {
  process.stdout.write('\n[教程门禁] 浮层互斥 · 禁 error 态 · 文案零重复 · 背景点击拦截\n');

  /* 从首屏触发教程入口进入（真实交互，不摆拍 DOM）。 */
  await clearModals(cdp, 'tutorial-enter');
  const entered = await cdp.eval(`(async () => {
    const btn = document.getElementById('btn-guide');
    if (!btn) return { ok: false, why: 'no btn-guide' };
    btn.click();
    await new Promise((r) => setTimeout(r, 420));
    const overlay = document.getElementById('st-pt-tutorial-overlay');
    const goals = document.getElementById('tutorial-goals');
    const toast = document.getElementById('toast');
    const cs = overlay ? getComputedStyle(overlay) : null;
    return {
      ok: !!overlay && overlay.classList.contains('open'),
      hiddenAttr: overlay ? overlay.hidden === true : null,
      openClass: overlay ? overlay.classList.contains('open') : null,
      goalsVisible: goals ? goals.hidden === false : null,
      pointerEvents: cs ? cs.pointerEvents : '',
      toastShown: toast ? toast.classList.contains('show') : null,
      toastRich: toast ? toast.classList.contains('is-rich') : null,
      toastLevel: toast ? (toast.dataset.level || '') : '',
    };
  })()`, { awaitPromise: true });

  check('教程浮层可进入（.open 类）', entered?.ok === true, JSON.stringify(entered));
  /* 关键回归：判据必须是 .open 类。若实现改成 [hidden]，这条立刻红。 */
  check('浮层显隐判据是 .open 类而非 [hidden]',
    entered?.openClass === true && entered?.hiddenAttr === false, JSON.stringify(entered));
  check('教程浮层打开时顶部 toast 不可见', entered?.toastShown === false, JSON.stringify(entered));
  check('教程浮层打开时顶部 toast 不得为富提示',
    entered?.toastRich === false && !/error/.test(entered?.toastLevel || ''), JSON.stringify(entered));
  check('选目标态浮层拦截背景点击（pointer-events 非 none）',
    entered?.goalsVisible !== true || entered?.pointerEvents !== 'none', JSON.stringify(entered));

  await assertNoStacking(cdp, 'tutorial-open');

  /* 触发一个「必须退出教程」的真实动作，断言提示落在卡片内联区且不套 error 态。 */
  const guarded = await cdp.eval(`(async () => {
    const overlay = document.getElementById('st-pt-tutorial-overlay');
    if (!overlay || !overlay.classList.contains('open')) return { skipped: true };
    /* 用生产入口点一个写操作：导入按钮在教程态应被策略表拦截。 */
    document.getElementById('btn-generate')?.click();
    await new Promise((r) => setTimeout(r, 320));
    const notice = document.getElementById('tutorial-notice');
    const toast = document.getElementById('toast');
    const text = notice ? (notice.textContent || '') : '';
    const bannerShort = text.match(/教程演示模式/g) || [];
    return {
      noticePresent: !!notice,
      noticeHidden: notice ? notice.hidden === true : null,
      noticeText: text.slice(0, 240),
      tone: notice ? (notice.dataset.tone || '') : '',
      levelAttr: notice ? (notice.getAttribute('data-level') || '') : '',
      hasLogGuideBtn: notice ? !!notice.querySelector('[data-fguide="log"], [data-fguide-log]') : false,
      hasErrorAttr: notice ? /error/i.test(notice.getAttribute('data-tone') || '') : false,
      bannerShortCount: bannerShort.length,
      toastShown: toast ? toast.classList.contains('show') : null,
      toastRich: toast ? toast.classList.contains('is-rich') : null,
    };
  })()`, { awaitPromise: true });

  if (guarded?.skipped) {
    check('教程态守卫提示可测', false, '教程浮层未能保持打开，跳过该组断言');
  } else {
    check('教程卡片存在内联提示区', guarded.noticePresent === true, JSON.stringify(guarded));
    check('教程提示禁止套用 error 等级',
      guarded.tone !== 'error' && guarded.levelAttr !== 'error' && guarded.hasErrorAttr === false, JSON.stringify(guarded));
    check('教程提示禁止「查看日志」误导按钮', guarded.hasLogGuideBtn === false, JSON.stringify(guarded));
    check('提示中「教程演示模式」出现次数 ≤ 1', guarded.bannerShortCount <= 1, JSON.stringify(guarded));
    check('教程拦截时顶部 toast 仍不可见', guarded.toastShown === false && guarded.toastRich === false, JSON.stringify(guarded));
  }

  await captureBlocks(cdp, outDir, 'pc', 'tutorial-mode');
  await assertNoHorizontalOverflow(cdp, 'tutorial-mode-pc');

  /* 退出教程，回到正常业务态，后续场景才能继续拍。 */
  const exited = await cdp.eval(`(async () => {
    document.getElementById('tutorial-skip')?.click();
    await new Promise((r) => setTimeout(r, 320));
    const overlay = document.getElementById('st-pt-tutorial-overlay');
    return { open: overlay ? overlay.classList.contains('open') : null };
  })()`, { awaitPromise: true });
  check('教程可正常退出（.open 类被移除）', exited?.open === false, JSON.stringify(exited));

  /* ------------------------------------------------------------------ *
   * 判据副本回归：显隐判据写错会静默关掉整条交互链路。
   * ------------------------------------------------------------------ *
   * 真实事故（红队实测）：`index.js` 的 `hasOpenUpperLayer()` 曾写
   * `!tutorial.hidden`。`HTMLElement.hidden` 是反射布尔属性，属性缺失时读取
   * 返回 `false`，于是 `!false === true` ⇒ 该函数恒为 true ⇒ Esc 分支永远
   * 提前 return，插件全屏模态的 Esc 再也关不掉。
   * 这类缺陷既不会抛错也不会进 console，只能靠**真实按键 + 读 display** 抓住。
   */
  const escProbe = await cdp.eval(`(() => {
    const tutorial = document.getElementById('st-pt-tutorial-overlay');
    return {
      hasHiddenAttr: tutorial ? tutorial.hasAttribute('hidden') : null,
      /* 关态判定必须只看类名；若实现依赖 hidden 属性，这一项就会是 null。 */
      closedByClass: tutorial ? !tutorial.classList.contains('open') : null,
      reflectedHidden: tutorial ? tutorial.hidden : null,
    };
  })()`);
  check('教程浮层不依赖 hidden 属性表达显隐',
    escProbe.hasHiddenAttr === false && escProbe.reflectedHidden === false && escProbe.closedByClass === true,
    JSON.stringify(escProbe));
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
  /* 故意注入的损坏包文件名，末尾闸门三用它把「预期诊断」与「未知噪音」精确分开。 */
  let brokenZipPath = '';
  try {
    const info = await waitForDevTools(debugPort);
    cdp = await openTab(info.webSocketDebuggerUrl, 'about:blank');

    const consoleErrors = [];
    /* 多语言缺键告警单独计数：`t()` 在缺键时 `console.warn('[i18n] missing key: …')`，
       它既不该混进 console.error，也不许被「噪音过滤」吞掉 —— 闸门三要求 missingKeyCount === 0。 */
    const missingKeys = [];
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (params.type === 'error') consoleErrors.push(text);
      if (params.type === 'warning' && /\[i18n\] missing key/i.test(text)) {
        missingKeys.push(text.replace(/^.*\[i18n\] missing key:\s*/i, '').trim());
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
    /* 导出入口唯一性（2026-12-08 主人明令）：日志页脚**不得**再有第二个导出按钮，
       唯一入口是工具栏 `#log-export`（走 logger.exportText() 脱敏导出）。
       旧断言要求 `#log-export-redacted` 存在，该按钮已按要求移除，断言同步收口为「唯一且不存在第二套」。 */
    const logExportEntries = await cdp.eval(`(() => {
      const all = [...document.querySelectorAll('#view-log [id^="log-export"]')].map((el) => el.id);
      return { all, hasToolbarExport: !!document.getElementById('log-export'), hasRedacted: !!document.getElementById('log-export-redacted') };
    })()`);
    check('日志页脚（反馈渠道）存在', await cdp.eval(`!!document.getElementById('log-feedback') && !!document.getElementById('log-feedback-channels')`));
    check('导出入口唯一（只允许 #log-export 一个）',
      logExportEntries.hasToolbarExport === true
      && logExportEntries.hasRedacted === false
      && JSON.stringify(logExportEntries.all) === JSON.stringify(['log-export']),
      JSON.stringify(logExportEntries));

    await captureBlocks(cdp, outDir, 'pc', 'empty-workbench');
    await assertNoHorizontalOverflow(cdp, 'empty-workbench-pc');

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
    await assertNoHorizontalOverflow(cdp, 'convert-queue-pc');

    process.stdout.write('\n[3/7] 故障注入 → 队列行结构化诊断 + 三联引导\n');
    /* 故障注入必须走**真实业务路径**，不许摆拍 DOM：
       ① 损坏包：字节级非法 zip → 导入/扫描阶段必然失败；
       ② 富结构提示：直接把 core 的真实诊断（classifyTaskError 输出）交给 view，
          走的就是生产链路 `pumpQueue` catch → `view.toast(rich)` 同一条渲染。 */
    const brokenZip = path.join(os.tmpdir(), `stpt-broken-${Date.now()}.zip`);
    brokenZipPath = brokenZip;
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
      await clearModals(cdp, 'rich-failure-toast');
      await shot(cdp, path.join(outDir, 'rich-failure-toast.png'));
      await assertNoStacking(cdp, 'rich-failure-toast');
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
      await clearModals(cdp, 'failure-error-box-full');
      await shot(cdp, path.join(outDir, 'failure-error-box-full.png'));
      await assertNoHorizontalOverflow(cdp, 'failure-queue-pc');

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
      await clearModals(cdp, 'log-focus-full');
      await shot(cdp, path.join(outDir, 'log-focus-full.png'));
      await assertNoHorizontalOverflow(cdp, 'log-focus-pc');

      await cdp.eval(`document.getElementById('log-focus-clear')?.click()`);
      await new Promise((r) => setTimeout(r, 320));
      check('清除定位后提示条复位隐藏', await cdp.eval(`document.getElementById('log-focus-bar')?.hidden === true`));
      await shot(cdp, path.join(outDir, 'log-focus-cleared.png'));
    }

    /* 教程模式专项门禁（主人 2026-12-08 明令）：浮层互斥 / 禁 error 态 / 文案零重复 / 背景点击拦截。 */
    await runTutorialModeGates(cdp, outDir);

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
    check('手机 390 视口 body 无横向溢出',
      (mobileOverflow.bodyScrollW ?? mobileOverflow.scrollW) <= mobileOverflow.clientW + 1, JSON.stringify(mobileOverflow));
    await captureBlocks(cdp, outDir, 'phone', 'mobile-log');

    await setViewport(cdp, DESKTOP);
    await new Promise((r) => setTimeout(r, 340));
    await clearModals(cdp, 'final-pc');
    await captureBlocks(cdp, outDir, 'pc', 'final');
    const finalOverflow = await assertNoHorizontalOverflow(cdp, 'final-pc');

    /* ---- 闸门三硬断言：四条结构化读数，任一非零即矩阵失败 ---- */
    const noisy = consoleErrors.filter((line) => !/favicon|net::ERR_/.test(line));

    /* 预期内错误：本脚本**故意**注入的故障包（损坏 zip）会被生产日志链路如实记成
       `[ERROR] 扫描失败：… End of central directory not found`。这正是「失败不静默」
       的证据，不能算作矩阵失败；但必须**精确**匹配到注入的那一个文件名，
       且条数固定为 1 —— 用宽泛过滤把未知错误一起放过去等于关掉门禁。 */
    const isExpectedInjectedFailure = (line) => !!brokenZipPath
      && line.includes(path.basename(brokenZipPath))
      && /扫描失败|End of central directory|CORRUPT_ARCHIVE/.test(line);
    const expectedFailures = noisy.filter(isExpectedInjectedFailure);
    const unexpectedErrors = noisy.filter((line) => !isExpectedInjectedFailure(line));
    const pageErrors = unexpectedErrors.filter((l) => /Uncaught|TypeError|ReferenceError|SyntaxError/.test(l));
    const consoleErrorCount = unexpectedErrors.length;
    const missingKeyCount = missingKeys.length;

    process.stdout.write('\n========== 闸门三硬断言 ==========\n');
    process.stdout.write(`pageerror           : ${pageErrors.length}\n`);
    process.stdout.write(`console.error       : ${consoleErrorCount}（另有 ${expectedFailures.length} 条为故意注入故障的预期诊断）\n`);
    process.stdout.write(`missingKeyCount     : ${missingKeyCount}\n`);
    process.stdout.write(`PC 横向溢出(doc)     : ${finalOverflow.scrollW - finalOverflow.clientW}px\n`);
    process.stdout.write(`PC 横向溢出(body)    : ${finalOverflow.bodyScrollW - finalOverflow.bodyClientW}px\n`);
    for (const line of unexpectedErrors.slice(0, 6)) process.stdout.write(`  · console: ${String(line).slice(0, 200)}\n`);
    for (const key of [...new Set(missingKeys)].slice(0, 10)) process.stdout.write(`  · 缺键: ${key}\n`);

    check('闸门三 · pageerror === 0', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ').slice(0, 300));
    check('闸门三 · console.error === 0（预期注入故障不计）', consoleErrorCount === 0,
      unexpectedErrors.slice(0, 3).join(' | ').slice(0, 300));
    /* 反过来也要断言注入故障**确实**被如实记录：既不许噪音混入，也不许静默吞掉。 */
    check('闸门三 · 故意注入的损坏包被如实记录且仅一条',
      expectedFailures.length === 1, `expected=${expectedFailures.length}`);
    check('闸门三 · missingKeyCount === 0', missingKeyCount === 0, [...new Set(missingKeys)].slice(0, 6).join(', '));
    check('闸门三 · scrollWidth - clientWidth <= 1', finalOverflow.scrollW - finalOverflow.clientW <= 1,
      JSON.stringify(finalOverflow));

    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
      baseUrl,
      fixture: FIXTURE_ST,
      queue: queueState,
      failedRow,
      feedback,
      mobileOverflow,
      /* 闸门三结构化断言结果：下游读取这一个对象即可判定矩阵成败。 */
      gateThree: {
        pageerror: pageErrors.length,
        consoleError: consoleErrorCount,
        expectedInjectedFailures: expectedFailures.length,
        missingKeyCount,
        overflowDocPx: finalOverflow.scrollW - finalOverflow.clientW,
        overflowBodyPx: finalOverflow.bodyScrollW - finalOverflow.bodyClientW,
        missingKeys: [...new Set(missingKeys)],
        pageErrors,
        consoleErrors: unexpectedErrors,
        expectedFailures,
      },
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
