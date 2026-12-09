/**
 * 扩展管理列表行布局实机审计（无头 CDP，禁缓存）
 *
 * ## 为什么必须有这个脚本
 *
 * 仓库里原有的 `scripts/probe-ext-row.cjs` 只检查「入口按钮是否存在、弹层是否打开」，
 * **不测量任何几何或计算样式**。因此 `.ext-ext-row` 被写成 `flex-wrap:wrap`
 * 导致每个扩展占三四行、行间大片空白时，旧探测脚本依然全绿通过。
 *
 * 本脚本补上渲染层证据：
 * - 注入与 `workbench-view.js` 真实渲染同构的行（class 结构一致、含超长 URL 极端用例）；
 * - 读 `getBoundingClientRect` 与 `getComputedStyle`；
 * - 按 spec（`.trellis/spec/frontend/ext-row-layout.md`）判据输出 pass/fail。
 *
 * ## 判据
 *
 * | 判据 | 阈值 |
 * |---|---|
 * | 行内子元素 top 极差 | ≤ 8px（未被 flex 散开） |
 * | 行高 | ≤ 56px（未因换行膨胀） |
 * | 计算样式 `flex-wrap` | 桌面态必须是 `nowrap` |
 * | 省略号元素 | 0 个（禁用 `text-overflow:ellipsis`） |
 *
 * ## 用法
 *
 * ```
 * # 1. 先用系统进程起一个静态服务（铁律：禁用 agent 内置后台 shell）
 * #    python3 -m http.server <端口> --directory dist
 * # 2. 起无头 Chrome 带远程调试端口
 * #    /opt/google/chrome/chrome --headless=new --remote-debugging-port=<端口> \
 *        --user-data-dir=<临时目录>/profile --no-sandbox --disable-gpu about:blank
 * # 3. 跑本脚本
 * node scripts/audit-ext-row-geometry.mjs --url http://127.0.0.1:<端口>/ \
 *      --cdp http://127.0.0.1:<调试端口> --out <输出 json>
 * ```
 *
 * 端口与 URL 一律由参数传入，脚本内不写死任何地址。
 */

import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/* ── 参数解析（不硬编码任何地址，全部来自命令行） ── */

function parseArgs(argv) {
  const out = { url: '', cdp: '', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--url' && next) { out.url = next; i += 1; }
    else if (flag === '--cdp' && next) { out.cdp = next; i += 1; }
    else if (flag === '--out' && next) { out.out = next; i += 1; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.cdp) {
  console.error('用法：node scripts/audit-ext-row-geometry.mjs --url <页面URL> --cdp <调试端点> [--out <json路径>]');
  process.exit(2);
}

/* ── CDP 最小客户端 ── */

async function pickPageTarget(cdpBase) {
  const res = await fetch(`${cdpBase.replace(/\/+$/, '')}/json/list`);
  const list = await res.json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('CDP 没有可用的 page target');
  return page.webSocketDebuggerUrl;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(new Error(`WebSocket 连接失败：${e?.message || 'unknown'}`));
  });
}

let seq = 0;
function send(ws, method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== id) return;
      ws.removeEventListener('message', onMsg);
      if (msg.error) reject(new Error(`${method} 失败：${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(ws, expression) {
  const r = await send(ws, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r?.exceptionDetails) {
    throw new Error(`页面内异常：${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`);
  }
  return r?.result?.value;
}

/* ── 注入与测量 ── */

const MEASURE = `(() => {
  const app = document.querySelector('#app.app-container');
  if (!app) return { ok: false, reason: 'no-app-container' };

  const old = document.getElementById('__extrow_audit_host');
  if (old) old.remove();

  const host = document.createElement('div');
  host.id = '__extrow_audit_host';
  host.className = 'ext-list';
  host.style.cssText = 'width:100%;padding:8px';
  app.appendChild(host);

  const samples = [
    { tag: 'short', repo: 'ST-pack-transfer' },
    { tag: 'long', repo: 'another-extremely-long-repository-name-segment-used-for-wrap-check' },
  ];
  host.innerHTML = samples.map((s) => (
    '<div class="ext-entry is-ok ext-ext-row" role="listitem" data-audit-row="' + s.tag + '">'
    + '<label class="check ext-dev-check"><input type="checkbox"></label>'
    + '<span class="ext-remote-url"><span class="ext-site-badge"><i class="fa-brands fa-github"></i></span>'
    +   '<span class="ext-author">some-long-owner-name</span>'
    +   '<span class="ext-repo">' + s.repo + '</span></span>'
    + '<span class="ext-flag ext-kind-tag is-orig">原始</span>'
    + '<span class="ext-state ext-version-badge is-latest">1.0.1</span>'
    + '<span class="ext-auto"><select class="ext-up-mode"><option>每24h</option></select></span>'
    + '</div>'
  )).join('');

  void host.offsetHeight; /* 强制同步布局 */

  const rows = Array.from(host.querySelectorAll('.ext-ext-row')).map((row) => {
    const rr = row.getBoundingClientRect();
    const cs = getComputedStyle(row);
    const kids = Array.from(row.children).map((c) => {
      const cr = c.getBoundingClientRect();
      return { cls: String(c.className || '').slice(0, 40), top: Math.round(cr.top - rr.top), height: Math.round(cr.height) };
    });
    const tops = kids.filter((k) => k.height > 0).map((k) => k.top);
    const spread = tops.length ? Math.max(...tops) - Math.min(...tops) : 0;
    const ellipsis = Array.from(row.querySelectorAll('*'))
      .filter((el) => getComputedStyle(el).textOverflow === 'ellipsis')
      .map((el) => String(el.className || el.tagName).slice(0, 40));
    return {
      tag: row.dataset.auditRow || '',
      rowHeight: Math.round(rr.height),
      rowWidth: Math.round(rr.width),
      flexWrap: cs.flexWrap,
      childTopSpread: spread,
      hasEllipsis: ellipsis,
      kids,
    };
  });

  const appDataView = app.getAttribute('data-view') || '';
  host.remove();

  /* 判据：桌面态才要求 nowrap；手机态允许 wrap（两行布局）。 */
  const isDesktop = appDataView !== 'mobile';
  const checks = {
    childTopSpreadOk: rows.every((r) => r.childTopSpread <= 8),
    rowHeightOk: rows.every((r) => r.rowHeight <= 56),
    noEllipsis: rows.every((r) => r.hasEllipsis.length === 0),
    flexWrapOk: isDesktop ? rows.every((r) => r.flexWrap === 'nowrap') : true,
  };

  return {
    ok: true,
    appDataView,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    total: rows.length,
    rows,
    checks,
    passed: Object.values(checks).every(Boolean),
  };
})()`;

const wsUrl = await pickPageTarget(args.cdp);
const ws = await connect(wsUrl);
await send(ws, 'Page.enable');
await send(ws, 'Runtime.enable');
await send(ws, 'Network.enable');
/* 缓存必须禁用：否则量到的是修改前的旧样式，会误判「修复无效」。 */
await send(ws, 'Network.setCacheDisabled', { cacheDisabled: true });
await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send(ws, 'Page.navigate', { url: args.url });
await delay(3000);
await send(ws, 'Page.reload', { ignoreCache: true });
await delay(3000);

const result = await evaluate(ws, MEASURE);
ws.close();

const report = { page: args.url, measuredAt: new Date().toISOString(), ...result };
if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2));

console.log(JSON.stringify({
  ok: report.ok,
  reason: report.reason,
  appDataView: report.appDataView,
  viewport: report.viewport,
  total: report.total,
  checks: report.checks,
  passed: report.passed,
  rows: (report.rows || []).map((r) => ({
    tag: r.tag, rowHeight: r.rowHeight, flexWrap: r.flexWrap,
    childTopSpread: r.childTopSpread, hasEllipsis: r.hasEllipsis,
  })),
}, null, 2));

process.exit(report.passed ? 0 : 1);
