#!/usr/bin/env node
/**
 * 全域正常业务场景 + 多视口几何审计（原生无头 Chromium CDP，零 Playwright 依赖）。
 *
 * 与 docs:shots（只拍教程演示态）不同，本脚本全部切入**正常使用模式**，导入真实测试包，
 * 依次遍历全应用真实交互场景，并在 1440×900 / 900×700 / 390×844 / 320×568 四档视口
 * 下执行机器几何审计 + 落盘截图供多模态核验。
 *
 * 用法：node tooling/ui-full-audit-cdp.cjs [--port 3012] [--out test-results/ui-audit-cdp]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { startStaticServer } = require('../e2e/standalone/lib/static-server.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DEFAULT = path.join(REPO_ROOT, 'test-results', 'ui-audit-cdp');
const FIXTURE_ST = path.join(REPO_ROOT, 'fixtures', 'fixture-st.zip');
const FIXTURE_L = path.join(REPO_ROOT, 'fixtures', 'fixture-l.zip');

const VIEWPORTS = [
  { name: 'pc-1440', width: 1440, height: 900, mobile: false },
  { name: 'pc-900', width: 900, height: 700, mobile: false },
  { name: 'mob-390', width: 390, height: 844, mobile: true },
  { name: 'mob-320', width: 320, height: 568, mobile: true },
];

function parseArgs(argv) {
  const out = { port: 3012, out: OUT_DEFAULT, keepFailExit: true };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') out.port = Number(argv[++i]) || 3012;
    else if (argv[i] === '--out') out.out = path.resolve(argv[++i]);
    else if (argv[i] === '--no-fail') out.keepFailExit = false;
  }
  return out;
}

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
      this.ws.addEventListener('error', (e) => reject(new Error(e?.message || 'ws error')), { once: true });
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
      for (const fn of (this.events.get(msg.method) || [])) {
        try { fn(msg.params); } catch { /* ignore */ }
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
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error';
      throw new Error(desc.split('\n')[0]);
    }
    return res.result?.value;
  }
  async close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* next */ }
  }
  throw new Error('未找到系统 Chromium');
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

async function waitForDevTools(port, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const info = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      if (info?.webSocketDebuggerUrl) return info;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('DevTools 启动超时');
}

async function openTab(browserWs, url) {
  const httpBase = browserWs.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const target = await new Promise((resolve, reject) => {
    const req = http.request(`${httpBase}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end();
  });
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  return cdp;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cdp, expr, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const val = await cdp.eval(expr);
      if (val) return val;
    } catch { /* retry */ }
    await sleep(120);
  }
  throw new Error(`等待超时: ${expr}`);
}

async function setViewport(cdp, vp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: vp.mobile,
    hasTouch: vp.mobile,
  });
  await sleep(220);
}

async function uploadFile(cdp, inputSelector, filePath) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: inputSelector });
  if (!nodeId) throw new Error(`未找到上传框: ${inputSelector}`);
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [filePath] });
  await cdp.eval(`document.querySelector(${JSON.stringify(inputSelector)}).dispatchEvent(new Event('change', { bubbles: true }))`);
}

/**
 * 在页面内执行全面几何与语义冗余审计。
 * 返回问题列表：{ kind, severity, detail, selector }
 */
const PAGE_AUDIT_FN = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const app = document.getElementById('app');
  const isMobile = app?.dataset.view === 'mobile';
  const findings = [];

  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    for (let p = el; p; p = p.parentElement) {
      if (p.hasAttribute && p.hasAttribute('hidden')) return false;
      if (p.tagName === 'DIALOG' && !p.hasAttribute('open')) return false;
      const cs = getComputedStyle(p);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const desc = (el) => {
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    const txt = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 28);
    return el.tagName.toLowerCase() + id + cls + (txt ? '("' + txt + '")' : '');
  };

  /* 1. 横向溢出（整页或 #app） */
  if (document.documentElement.scrollWidth > vw + 1) {
    findings.push({
      kind: 'doc-overflow-x',
      severity: 'P0',
      detail: 'documentElement.scrollWidth=' + document.documentElement.scrollWidth + ' > vw=' + vw,
    });
  }
  if (app && app.scrollWidth > app.clientWidth + 1) {
    findings.push({
      kind: 'app-overflow-x',
      severity: 'P0',
      detail: '#app.scrollWidth=' + app.scrollWidth + ' > clientWidth=' + app.clientWidth,
    });
  }

  /* 2. 同容器内兄弟/关键交互元素碰撞重叠（如 [宿主|包内|开发者] 压到 [数据包] 上） */
  const checkOverlapIn = (selector) => {
    for (const container of document.querySelectorAll(selector)) {
      if (!isVis(container)) continue;
      const kids = Array.from(container.children).filter((c) => isVis(c));
      for (let i = 0; i < kids.length; i++) {
        const a = kids[i].getBoundingClientRect();
        for (let j = i + 1; j < kids.length; j++) {
          const b = kids[j].getBoundingClientRect();
          const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          if (ix > 2 && iy > 2) {
            findings.push({
              kind: 'sibling-overlap',
              severity: 'P0',
              detail: desc(kids[i]) + ' 与 ' + desc(kids[j]) + ' 重叠 ' + Math.round(ix) + 'x' + Math.round(iy) + 'px',
              container: desc(container),
            });
          }
        }
      }
    }
  };
  checkOverlapIn('.panel-head, .panel-actions, .app-header, .header-actions, .view-switch, .vol-head, .tree-row, .tree-main, .tree-extra, .zone-tools, .ext-list-head, .ext-head-action-row, .ext-unified-actions, .log-toolbar, .cloud-action-buttons, .lan-peer-actions');

  /* 3. 容器内功能文字 / 说明文字被右边界裁切（scrollWidth > clientWidth 或 rect.right > 裁剪父容器） */
  const hasOverflowAncestorX = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 1) return true;
    }
    return false;
  };
  const clipTargets = document.querySelectorAll(
    '#app button, #app .seg-btn, #app .ext-act-btn, #app .esr-name, #app .esr-hint, #app .ext-note, #app .cloud-settings-guide, #app .badge, #app .tree-pill, #app .extmode-btn, #app .tree-size, #app .vol-total, #app .cms-toggle, #app .zone-tab, #app .zmcb-btn'
  );
  for (const el of clipTargets) {
    if (!isVis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1.5 && !hasOverflowAncestorX(el)) {
      findings.push({
        kind: 'out-of-viewport-right',
        severity: 'P0',
        detail: desc(el) + ' right=' + Math.round(r.right) + ' > vw=' + vw,
      });
    }
    /* 检查是否刺穿其最近的 overflow:hidden/clip 祖先右边界 */
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (ps.overflowX === 'hidden' || ps.overflowX === 'clip') {
        const pr = p.getBoundingClientRect();
        if (r.right > pr.right + 1.5) {
          findings.push({
            kind: 'clipped-by-parent',
            severity: 'P0',
            detail: desc(el) + ' right=' + Math.round(r.right) + ' 被父容器 ' + desc(p) + ' right=' + Math.round(pr.right) + ' 裁切',
          });
        }
        break;
      }
    }
    /* 自身 overflow hidden/clip 且 scrollWidth > clientWidth（无 ellipsis 长文件名除外） */
    const cs = getComputedStyle(el);
    if ((cs.overflowX === 'hidden' || cs.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 2 && cs.textOverflow !== 'ellipsis') {
      findings.push({
        kind: 'self-text-clipped',
        severity: 'P0',
        detail: desc(el) + ' scrollWidth=' + el.scrollWidth + ' > clientWidth=' + el.clientWidth,
      });
    }
  }

  /* 4. 短标签与一级类目名意外折行（如「聊天\n记录」「角色\n卡」） */
  const noWrapLabels = document.querySelectorAll(
    '#app .tree-row[style*="--depth:0"] .tree-label, #app .view-switch-btn, #app .seg-btn, #app .ext-act-btn, #app .ext-ref-switch .esr-name, #app .zone-tab, #app .zmcb-btn, #app .cms-toggle'
  );
  for (const el of noWrapLabels) {
    if (!isVis(el)) continue;
    /* 只测纯文本/首行节点（排除子 badge/note） */
    const range = document.createRange();
    const firstText = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.textContent.trim());
    if (firstText) {
      range.selectNodeContents(firstText);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
      /* 同一段短中文/英文名如果跨超过 1 行（y 差大于 4px）即被压折 */
      if (rects.length > 1) {
        const ys = new Set(rects.map((r) => Math.round(r.top / 4)));
        if (ys.size > 1) {
          findings.push({
            kind: 'label-wrapped',
            severity: 'P0',
            detail: desc(el) + ' 被挤压折成 ' + ys.size + ' 行（宽=' + Math.round(el.getBoundingClientRect().width) + 'px）',
          });
        }
      }
    }
  }

  /* 5. 重复颜色图例（.vol-card 内既有 .vc-legend 又有 .tree-dot） */
  for (const card of document.querySelectorAll('#app .vol-card')) {
    if (!isVis(card)) continue;
    const hasLegend = !!card.querySelector('.vc-legend');
    const hasDots = !!card.querySelector('.tree-dot');
    if (hasLegend && hasDots) {
      findings.push({
        kind: 'duplicate-color-legend',
        severity: 'P0',
        detail: '卡片 ' + desc(card) + ' 同时存在占用条图例(.vc-legend)与下方树行色点(.tree-dot)',
      });
    }
  }

  /* 6. 一行出现多个对勾撞车（.tree-check 与 .tree-pill .pill-sym / .row-bulk 在同一水平带） */
  for (const row of document.querySelectorAll('#app .tree-row')) {
    if (!isVis(row)) continue;
    const chk = row.querySelector('.tree-check');
    const sym = row.querySelector('.tree-pill .pill-sym');
    const bulk = row.querySelector('.row-bulk');
    if (chk && isVis(chk) && sym && isVis(sym)) {
      const cr = chk.getBoundingClientRect();
      const sr = sym.getBoundingClientRect();
      const br = bulk && isVis(bulk) ? bulk.getBoundingClientRect() : null;
      if (Math.abs(cr.top - sr.top) < 10 || (br && Math.abs(cr.top - br.top) < 10)) {
        findings.push({
          kind: 'tree-row-multi-check-same-line',
          severity: 'P1',
          detail: desc(row) + ' 同一水平行同时出现复选框、符号图标与批量动作按钮',
        });
      }
    }
  }

  /* 7. 手机端多滚动条检查（若顶层 dialog[open] 锁住背景，只查弹窗内部） */
  if (isMobile) {
    const openDlg = document.querySelector('#app dialog[open]');
    const scopeRoot = openDlg || document.getElementById('app');
    const scrollers = [];
    for (const el of (scopeRoot ? scopeRoot.querySelectorAll('*') : [])) {
      if (!isVis(el)) continue;
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 6) {
        scrollers.push(desc(el));
      }
    }
    if (scrollers.length > 1) {
      findings.push({
        kind: 'mobile-multi-scrollers',
        severity: 'P1',
        detail: '手机态存在 ' + scrollers.length + ' 个活动纵向滚动容器: ' + scrollers.join(', '),
      });
    }
  }

  /* 8. 存储审查图例多类目配色不得全部回落同一颜色（UI-07） */
  const siDots = Array.from(document.querySelectorAll('#si-legend .usage-legend-dot')).filter(isVis);
  if (siDots.length >= 2) {
    const colors = new Set(siDots.map((d) => getComputedStyle(d).backgroundColor));
    if (colors.size <= 1) {
      findings.push({
        kind: 'si-legend-single-color',
        severity: 'P0',
        detail: '存储审查图例共 ' + siDots.length + ' 项但颜色全相同: ' + Array.from(colors).join(','),
      });
    }
  }

  return findings;
})()`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const distDir = path.join(REPO_ROOT, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('缺少 dist/index.html，请先运行 npm run build');
  }
  fs.mkdirSync(path.join(args.out, 'shots'), { recursive: true });

  const server = await startStaticServer({
    port: args.port,
    mounts: [{ prefix: '/ST-pack-transfer/', root: distDir }],
  });
  const baseUrl = server.mounts[0].url;
  const chromium = findChromium();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-audit-'));
  const devPort = args.port + 100;
  const chrome = spawn(chromium, [
    '--headless=new',
    `--remote-debugging-port=${devPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const pageErrors = [];
  const allFindings = [];
  let cdp = null;

  try {
    const info = await waitForDevTools(devPort);
    cdp = await openTab(info.webSocketDebuggerUrl, baseUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('DOM.enable');
    cdp.on('Runtime.exceptionThrown', (p) => {
      const msg = p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception';
      pageErrors.push(msg.split('\n')[0]);
    });

    await waitFor(cdp, `Boolean(document.getElementById('app') && document.getElementById('file-input'))`);
    await sleep(600);
    /* 退出教程模式进入真实正常模式，并清掉已打开的弹窗/引导 */
    await cdp.eval(`(() => {
      document.getElementById('tutorial-skip')?.click();
      document.getElementById('tutorial-banner-exit')?.click();
      for (const dlg of document.querySelectorAll('dialog[open]')) { try { dlg.close(); } catch {} }
      const ov = document.getElementById('st-pt-tutorial-overlay');
      if (ov) ov.classList.remove('open');
    })()`);
    await waitFor(cdp, `Boolean(document.getElementById('tutorial-banner')?.hidden)`);
    /* 退出教程后自动弹出更新日志是异步的，等其挂载后点关闭按钮，避免遮挡后续场景 01/02 */
    await waitFor(cdp, `Boolean(document.querySelector('#app dialog[open]'))`, 2500).catch(() => {});
    await cdp.eval(`(() => {
      document.getElementById('modal-close')?.click();
      for (const dlg of document.querySelectorAll('dialog[open]')) { try { dlg.close(); } catch {} }
    })()`);
    await sleep(250);
    await sleep(400);

    /* 注入真实测试数据包（ST 与 Luker 两份，才能测单包 + 多包对比 + 树展开 + 扩展列表 + 导出） */
    await uploadFile(cdp, '#file-input', FIXTURE_ST);
    try {
      await waitFor(cdp, `document.querySelectorAll('#zone-body .pkg-card').length >= 1`);
    } catch (err) {
      const diag = await cdp.eval(`(() => ({
        bannerHidden: document.getElementById('tutorial-banner')?.hidden,
        overlayOpen: document.getElementById('st-pt-tutorial-overlay')?.classList.contains('open'),
        toast: document.getElementById('toast')?.textContent || '',
        zoneHtml: (document.getElementById('zone-body')?.innerHTML || '').slice(0, 400),
        lqRows: document.querySelectorAll('.lq-row').length,
      }))()`);
      console.error('上传诊断:', JSON.stringify(diag, null, 2), 'pageErrors:', pageErrors);
      throw err;
    }
    await uploadFile(cdp, '#file-input', FIXTURE_L);
    await waitFor(cdp, `document.querySelectorAll('#zone-body .pkg-card').length >= 2`);
    await sleep(400);

    const closeMobileDrawerScript = `
      if (document.getElementById('app')?.dataset.zoneOpen === '1') {
        document.getElementById('zone-mobile-collapse')?.click();
      }
    `;

    const runScenario = async (id, label, setupFn, { captureShots = true, keepModal = false } = {}) => {
      process.stdout.write(`\n[场景] ${id} · ${label}\n`);
      for (const vp of VIEWPORTS) {
        await setViewport(cdp, vp);
        if (!keepModal) {
          await cdp.eval(`(() => {
            document.getElementById('toast')?.classList.remove('show');
            for (const dlg of document.querySelectorAll('#app dialog[open]')) {
              document.getElementById('modal-close')?.click();
              try { if (dlg.open) dlg.close(); } catch {}
            }
          })()`);
        }
        await setupFn(vp);
        await sleep(260);
        const items = await cdp.eval(PAGE_AUDIT_FN);
        for (const f of items) {
          allFindings.push({ scenario: id, viewport: vp.name, ...f });
          process.stdout.write(`  ✗ [${vp.name}] (${f.severity}) ${f.kind}: ${f.detail}\n`);
        }
        if (items.length === 0) {
          process.stdout.write(`  ✓ [${vp.name}] 0 项几何违规\n`);
        }
        if (captureShots && (vp.name === 'pc-1440' || vp.name === 'mob-390')) {
          const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(args.out, 'shots', `${id}-${vp.name}.png`), Buffer.from(data, 'base64'));
        }
      }
    };

    /* 场景 1：正常单包图表 + 树展开 */
    await runScenario('01-chart-single-tree', '单包图表与树展开', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="chart"]')?.click();
        const tog = document.querySelector('.vol-card .tree-toggle:not(.empty)');
        if (tog && !tog.closest('.tree-row')?.classList.contains('expanded')) tog.click();
      })()`);
    });

    /* 场景 2：多包对比网格（每次重新查询未激活包卡逐个点击，防止 renderZones 重建 DOM 丢失引用） */
    await runScenario('02-chart-multi-pkg', '多包对比图表网格', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('#zone-tabs [data-zone="import"]')?.click();
        for (let i = 0; i < 4; i++) {
          const next = document.querySelector('#zone-body .pkg-card[data-pkg]:not(.is-active)');
          if (!next) break;
          next.click();
        }
        document.querySelector('#zone-body [data-pkgall]')?.click();
        document.querySelector('[data-wbview="chart"]')?.click();
      })()`);
    });

    /* 场景 3：生成导出包并查看导出区 + 手机数据包抽屉展开态 */
    await cdp.eval(`(() => {
      const btn = document.getElementById('btn-generate');
      if (btn && !btn.disabled) btn.click();
    })()`);
    await waitFor(cdp, `(() => {
      const cnt = Number(document.getElementById('count-export')?.textContent || 0);
      return cnt >= 1;
    })()`, 20000).catch(() => {});
    await sleep(400);
    /* 关闭生成完成后自动弹出的转换报告弹窗，保证后续场景无遮挡 */
    await cdp.eval(`(() => {
      for (const dlg of document.querySelectorAll('dialog[open]')) { try { dlg.close(); } catch {} }
    })()`);
    await sleep(200);
    await runScenario('03-zone-export', '数据包列表与导出区', async () => {
      await cdp.eval(`(() => {
        for (const dlg of document.querySelectorAll('dialog[open]')) { try { dlg.close(); } catch {} }
        if (document.getElementById('app')?.dataset.view === 'mobile' && document.getElementById('app')?.dataset.zoneOpen !== '1') {
          document.querySelector('[data-wbview="zone"]')?.click();
        }
        document.querySelector('#zone-tabs [data-zone="export"]')?.click();
      })()`);
    });

    /* 场景 4：扩展管理 — 宿主 / 包内 / 开发者 三个子页签 */
    await runScenario('04-ext-host', '扩展管理 · 宿主标签', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="extension"]')?.click();
        document.querySelector('#extmgr-tabs [data-exttab="host"]')?.click();
      })()`);
    });
    await runScenario('05-ext-package', '扩展管理 · 包内标签', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="extension"]')?.click();
        document.querySelector('#extmgr-tabs [data-exttab="package"]')?.click();
      })()`);
    });
    await runScenario('06-ext-dev', '扩展管理 · 开发者标签', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="extension"]')?.click();
        document.querySelector('#extmgr-tabs [data-exttab="cred"]')?.click();
        document.querySelectorAll('.ext-settings-card, .ext-accounts').forEach((d) => { d.open = true; });
      })()`);
    });

    /* 场景 7：迁移与备份 — LAN / S3 / WebDAV */
    await runScenario('07-transfer-lan', '迁移与备份 · 局域网', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="transfer"]')?.click();
        document.querySelector('#transfer-tabs [data-transfer-tab="lan"]')?.click();
      })()`);
    });
    await runScenario('08-transfer-cloud', '迁移与备份 · 云端 S3', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="transfer"]')?.click();
        document.querySelector('#transfer-tabs [data-transfer-tab="cloud"]')?.click();
        document.querySelector('#cloud-provider-tabs [data-cloud-provider="s3"]')?.click();
      })()`);
    });
    await runScenario('08b-transfer-webdav', '迁移与备份 · 云端 WebDAV', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="transfer"]')?.click();
        document.querySelector('#transfer-tabs [data-transfer-tab="cloud"]')?.click();
        document.querySelector('#cloud-provider-tabs [data-cloud-provider="webdav"]')?.click();
      })()`);
    });

    /* 场景 8：存储审查（点击浏览器配额行） */
    await runScenario('09-storage-inspector', '存储审查', async () => {
      await cdp.eval(`(() => {
        ${closeMobileDrawerScript}
        document.querySelector('[data-wbview="chart"]')?.click();
        const q = document.querySelector('#quota-head .quota-row');
        if (q) q.click();
      })()`);
    });

    /* 场景 9：设置面板 + 更新中心弹窗 */
    await runScenario('10-settings', '设置面板', async () => {
      await cdp.eval(`(() => {
        document.getElementById('si-close')?.click();
        if (document.getElementById('view-settings')?.hidden) {
          document.getElementById('btn-settings')?.click();
        }
      })()`);
    });
    await runScenario('11-update-center', '更新中心弹窗', async () => {
      await cdp.eval(`(() => {
        if (!document.getElementById('upd-block-host')) {
          if (document.getElementById('view-settings')?.hidden) document.getElementById('btn-settings')?.click();
          document.getElementById('settings-version')?.click();
        }
      })()`);
    }, { keepModal: true });

    /* 关闭弹窗与设置后测场景 10：日志与任务队列全展开态 */
    await cdp.eval(`(() => {
      document.getElementById('modal-close')?.click();
      document.getElementById('settings-close')?.click();
    })()`);
    await sleep(200);
    await runScenario('12-log-full', '日志全展开', async () => {
      await cdp.eval(`(() => {
        const bar = document.getElementById('workbench-progress');
        const logView = document.getElementById('view-log');
        for (let i = 0; i < 3 && (logView?.hidden || logView?.dataset.logExpand !== 'full'); i++) {
          bar?.click();
        }
        document.querySelector('#log-tabs [data-logtab="log"]')?.click();
      })()`);
    });
    await runScenario('13-queue-full', '任务队列全展开', async () => {
      await cdp.eval(`(() => {
        const bar = document.getElementById('workbench-progress');
        const logView = document.getElementById('view-log');
        for (let i = 0; i < 3 && (logView?.hidden || logView?.dataset.logExpand !== 'full'); i++) {
          bar?.click();
        }
        document.querySelector('#log-tabs [data-logtab="queue"]')?.click();
      })()`);
    });

    const summary = {
      timestamp: new Date().toISOString(),
      pageErrors,
      totalFindings: allFindings.length,
      byKind: allFindings.reduce((acc, f) => {
        acc[f.kind] = (acc[f.kind] || 0) + 1;
        return acc;
      }, {}),
      findings: allFindings,
    };
    fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(summary, null, 2));

    process.stdout.write('\n========== 全域正常业务场景几何审计摘要 ==========\n');
    process.stdout.write(`pageerror: ${pageErrors.length}\n`);
    process.stdout.write(`几何违规总计: ${allFindings.length}\n`);
    for (const [k, v] of Object.entries(summary.byKind)) {
      process.stdout.write(`  - ${k}: ${v}\n`);
    }
    process.stdout.write(`报告与截图目录: ${args.out}\n`);

    if (args.keepFailExit && (pageErrors.length > 0 || allFindings.length > 0)) {
      process.exitCode = 1;
    }
  } finally {
    if (cdp) await cdp.close();
    try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
    await server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('审计执行失败:', err);
  process.exit(1);
});
