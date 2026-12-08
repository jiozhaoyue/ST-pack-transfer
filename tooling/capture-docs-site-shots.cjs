#!/usr/bin/env node
/**
 * 文档站实机截图 + 排版体检（后台无头 Chromium · 原生 CDP）。
 *
 * 为什么不用内置浏览器工具：项目铁律要求一切页面验证走后台无头 Chromium 原生 CDP，
 * 因此这里复用 `capture-docs-shots.cjs` 已验证过的极简 CDP 客户端（零第三方依赖），
 * 只替换"打开哪里、量什么"。
 *
 * 它回答的是文档站自身的三个问题，与 24 张产品界面截图（`docs:shots`）互不重叠：
 *   1. 排版有没有溢出：任何页面在 1440×900 与 390×844 下都必须
 *      `scrollWidth ≤ clientWidth + 1`（铁律：禁止横向滚动条）；
 *   2. 暖调主题、侧边栏、页内目录、搜索、SVG 架构图与能力矩阵表格是否真的渲染出来；
 *   3. 正文有没有未解析的 Markdown：直接读渲染后的 `innerText` 找 `#` / `|---` / `[!NOTE]`，
 *      并把命中的页面记为失败（守卫 `check-docs-render.mjs` 的实机复核）。
 *
 * 前置：先 `npm run docs:build`（或直接跑 `npm run docs:shots-site`，本脚本会自行构建）。
 * 产物：`docs-screenshots/docs-site/<viewport>-<slug>.png`（不入公开圈，仅验收留证）。
 *
 * 用法：
 *   node tooling/capture-docs-site-shots.cjs            桌面 + 手机全页
 *   node tooling/capture-docs-site-shots.cjs --only=desktop
 *   node tooling/capture-docs-site-shots.cjs --skip-build
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { startStaticServer, DEFAULT_PORT } = require('../e2e/standalone/lib/static-server.cjs');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'docs');
const OUT = path.join(ROOT, 'docs-screenshots', 'docs-site');
const REPO_PREFIX = '/ST-pack-transfer/docs/';

/** 覆盖三类页面：首页（目录/搜索/能力矩阵）、长文档（表格/代码/SVG）、英文页（i18n）。 */
const PAGES = Object.freeze([
  { slug: 'index', label: '文档首页（目录 / 搜索 / 能力矩阵）' },
  { slug: 'restore', label: '恢复页（SVG 流程图 / 表格 / Callout）' },
  { slug: 'install', label: '安装页（代码块 / 步骤）' },
  { slug: 'faq', label: '常见问题（长表格）' },
  { slug: 'transfer', label: '备份传输（表格）' },
  { slug: 'restore.en', label: '英文恢复页（语言切换）' },
]);

const VIEWPORTS = Object.freeze({
  desktop: { width: 1440, height: 900, isMobile: false },
  mobile: { width: 390, height: 844, isMobile: true },
});

const args = new Set(process.argv.slice(2));
const skipBuild = args.has('--skip-build');
const onlyArg = [...args].find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.split('=')[1] : 'all';

function log(line) {
  process.stdout.write(`${line}\n`);
}

/* ---------------------------------------------------------------- 构建 */
if (!skipBuild) {
  log('先构建文档站（与 CI 同契约）…');
  const build = spawnSync('node', [path.join(ROOT, 'tooling', 'build-docs-site.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (build.status !== 0) {
    console.error('文档站构建失败，停止截图');
    process.exit(1);
  }
}
if (!fs.existsSync(DIST)) {
  console.error(`产物不存在：${DIST}（去掉 --skip-build 或先跑 npm run docs:build）`);
  process.exit(1);
}

/* ------------------------------------------------- CDP 极简客户端 */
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
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result || {});
        return;
      }
      if (!msg.method) return;
      const set = this._listeners.get(`${msg.sessionId || ''}:${msg.method}`);
      if (!set) return;
      for (const fn of [...set]) {
        try {
          fn(msg.params || {});
        } catch {
          /* 监听器异常不影响协议流 */
        }
      }
    });
  }

  on(key, fn) {
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
  }

  once(key) {
    return new Promise((resolve) => {
      const wrap = (payload) => {
        this._listeners.get(key)?.delete(wrap);
        resolve(payload);
      };
      this.on(key, wrap);
    });
  }

  send(method, params = {}, sessionId = null) {
    const id = ++this._seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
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
  }
}

async function waitUntil(check, timeout, label, interval = 100) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function launchChromium() {
  const bin = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
    .find((candidate) => fs.existsSync(candidate));
  if (!bin) throw new Error('找不到 Chromium（需要 /usr/bin/chromium）');

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpt-docs-site-'));
  const argv = [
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
  if (typeof process.getuid === 'function' && process.getuid() === 0) argv.unshift('--no-sandbox');

  const proc = spawn(bin, argv, { stdio: 'ignore' });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const port = await waitUntil(
    async () => {
      if (!fs.existsSync(portFile)) return null;
      const first = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
      return /^\d+$/.test(first) ? Number(first) : null;
    },
    20_000,
    '等待 DevToolsActivePort',
  );
  const info = await waitUntil(
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!res.ok) return null;
      const json = await res.json();
      return json.webSocketDebuggerUrl ? json : null;
    },
    10_000,
    '连接 DevTools HTTP 端点',
  );

  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('DevTools WebSocket 连接失败')), { once: true });
  });
  const client = new CdpClient(ws);

  return {
    client,
    async newPage(viewport) {
      const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
      await client.send('Page.enable', {}, sessionId);
      await client.send('Runtime.enable', {}, sessionId);
      await client.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: 1,
          mobile: !!viewport.isMobile,
          screenWidth: viewport.width,
          screenHeight: viewport.height,
        },
        sessionId,
      );
      if (viewport.isMobile) {
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId)
          .catch(() => {});
      }
      const evaluate = async (expression) => {
        const res = await client.send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true, userGesture: true },
          sessionId,
        );
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        }
        return res.result?.value;
      };
      return {
        sessionId,
        evaluate,
        async goto(url) {
          const loaded = client.once(`${sessionId}:Page.loadEventFired`);
          await client.send('Page.navigate', { url }, sessionId);
          await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 30_000))]);
          /* 字体与图片落地后再量尺寸，避免把未加载完的布局当成溢出。
             注意：`loading="lazy"` 的图片在视口外永远不会 complete，
             旧写法直接 await 其 onload 会把整轮跑到 CDP 30s 超时（实测 .en 页全挂），
             故只等「非懒加载」的图片，懒加载图按已就绪处理。 */
          await evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
          await evaluate(`Promise.all([...document.images]
            .filter((img) => img.getAttribute('loading') !== 'lazy')
            .map((img) => img.complete ? true : new Promise((resolve) => { img.onload = img.onerror = () => resolve(true); })))
            .then(() => true)`);
          await new Promise((resolve) => setTimeout(resolve, 250));
        },
        /* Runtime.evaluate 只吃表达式源码：函数式体检必须 stringify 后再执行。 */
        evaluateFn(fn) {
          return evaluate(`(${fn.toString()})()`);
        },
        async screenshot(file) {
          const { data } = await client.send(
            'Page.captureScreenshot',
            { format: 'png', captureBeyondViewport: false },
            sessionId,
          );
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, Buffer.from(data, 'base64'));
        },
      };
    },
    async close() {
      client.close();
      try {
        proc.kill('SIGTERM');
      } catch {
        /* 已退出 */
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        /* 临时目录清理失败不影响结果 */
      }
    },
  };
}

/* ------------------------------------------------------------- 体检 */
/**
 * 单页体检：溢出、主题、侧栏、页内目录、搜索框、SVG、表格、未解析 Markdown。
 * 全部读数来自渲染后的真实 DOM，不看源文件。
 */
const INSPECT = () => {
  const de = document.documentElement;
  const body = document.querySelector('.doc-body');
  const text = body ? body.innerText : '';
  const rawLines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => (
      /^#{1,6}\s/.test(line)
      || /^\|?[\s:|-]*\|[\s:|-]*-{3,}/.test(line)
      || /\{\%\s*[a-z]/i.test(line)
      || /\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(line)
    ));

  const overflows = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('.doc-body *')) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    if (style.overflowX !== 'visible') continue;
    const tag = el.tagName.toLowerCase();
    const cls = String(el.className).split(' ')[0] || '-';
    const key = tag + '.' + cls;
    if (seen.has(key)) continue;
    seen.add(key);
    overflows.push(key + ' ' + el.scrollWidth + '>' + el.clientWidth);
  }

  const theme = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
    || getComputedStyle(document.body).backgroundColor;

  return {
    viewport: `${innerWidth}x${innerHeight}`,
    docScrollWidth: de.scrollWidth,
    docClientWidth: de.clientWidth,
    horizontalOverflow: de.scrollWidth > de.clientWidth + 1,
    /* 手机上侧栏是 ☰ 折叠态，量"骨架是否在"而不是"是否可见"，否则断言本身是错的。 */
    sidebarPresent: document.querySelectorAll('.side-nav .side-link').length > 0,
    sidebarVisible: !!document.querySelector('.sidebar')
      && document.querySelector('.sidebar').getClientRects().length > 0,
    navToggleVisible: !!document.querySelector('.nav-toggle-label')
      && document.querySelector('.nav-toggle-label').getClientRects().length > 0,
    bodyVisible: !!body && body.getClientRects().length > 0 && body.getBoundingClientRect().width > 0,
    sidebarLinkCount: document.querySelectorAll('.side-nav .side-link').length,
    tocCount: document.querySelectorAll('#doc-toc a').length,
    searchVisible: !!document.querySelector('#docs-search-input')
      && document.querySelector('#docs-search-input').getClientRects().length > 0,
    svgCount: document.querySelectorAll('.doc-body svg, .doc-body img').length,
    tableCount: document.querySelectorAll('.doc-body table').length,
    calloutCount: document.querySelectorAll('.doc-body .callout').length,
    headingCount: document.querySelectorAll('.doc-body h1, .doc-body h2, .doc-body h3').length,
    rawMarkdown: rawLines.slice(0, 6),
    mdHrefs: [...document.querySelectorAll('.doc-body a[href$=".md"]')]
      .map((a) => a.getAttribute('href'))
      .filter((href) => href && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href))
      .slice(0, 6),
    bodyOverflows: overflows.slice(0, 6),
    theme,
  };
};

/* ------------------------------------------------------------- 主流程 */
async function main() {
  const server = await startStaticServer({
    port: Number(process.env.DOCS_SITE_PORT) || DEFAULT_PORT,
    mounts: [{ prefix: REPO_PREFIX, root: DIST }],
  });
  /* 挂载前缀是 `/ST-pack-transfer/docs/`，页面地址 = 前缀 + slug.html。 */
  const base = server.mounts[0].url;

  const browser = await launchChromium();
  const rows = [];
  const failures = [];

  try {
    for (const [name, viewport] of Object.entries(VIEWPORTS)) {
      if (only !== 'all' && only !== name) continue;
      const page = await browser.newPage(viewport);
      for (const target of PAGES) {
        const url = `${base}${target.slug}.html`;
        let result;
        try {
          await page.goto(url);
          result = await page.evaluateFn(INSPECT);
        } catch (error) {
          failures.push(`${name}/${target.slug} 打开失败：${error.message}`);
          log(`  ✗ ${name}/${target.slug} ${error.message}`);
          continue;
        }
        const file = path.join(OUT, `${name}-${target.slug}.png`);
        await page.screenshot(file);
        rows.push({ viewport: name, slug: target.slug, file, ...result });
        log(`  ✓ ${name}/${target.slug} ${result.viewport} overflow=${result.horizontalOverflow ? 'YES' : 'no'}`);

        if (result.horizontalOverflow) {
          failures.push(`${name}/${target.slug} 出现横向溢出：doc ${result.docScrollWidth} > ${result.docClientWidth}`);
        }
        if (result.bodyOverflows.length) {
          failures.push(`${name}/${target.slug} 正文元素溢出：${result.bodyOverflows.join('；')}`);
        }
        if (result.rawMarkdown.length) {
          failures.push(`${name}/${target.slug} 正文含未解析 Markdown：${result.rawMarkdown.join(' / ')}`);
        }
        if (result.mdHrefs.length) {
          failures.push(`${name}/${target.slug} 站内链接仍指向 .md：${result.mdHrefs.join(' / ')}`);
        }
        if (!result.bodyVisible) failures.push(`${name}/${target.slug} 正文区不可见`);
        if (!result.sidebarPresent) failures.push(`${name}/${target.slug} 侧栏骨架缺失`);
        if (name === 'desktop' && !result.sidebarVisible) {
          failures.push(`${name}/${target.slug} 桌面端侧边栏未渲染`);
        }
        if (name === 'mobile' && !result.navToggleVisible) {
          failures.push(`${name}/${target.slug} 手机端缺少 ☰ 目录开关`);
        }
        if (!result.searchVisible) failures.push(`${name}/${target.slug} 搜索框不可见`);
      }
      await page.screenshot(path.join(OUT, `${name}-zz-end.png`)).catch(() => {});
    }
  } finally {
    await browser.close();
    await server.close();
  }

  /* 汇总表：每行给足可核验读数，不写"已通过"了事。 */
  log('');
  log('视口      页面                 溢出  侧栏  目录  搜索  SVG/图  表格  Callout  标题  主题');
  for (const row of rows) {
    log([
      row.viewport.padEnd(9),
      row.slug.padEnd(20),
      String(row.horizontalOverflow ? 'YES' : 'no').padEnd(5),
      String(row.sidebarLinkCount).padEnd(5),
      String(row.tocCount).padEnd(5),
      String(row.searchVisible ? 'yes' : 'NO').padEnd(5),
      String(row.svgCount).padEnd(7),
      String(row.tableCount).padEnd(5),
      String(row.calloutCount).padEnd(8),
      String(row.headingCount).padEnd(5),
      row.theme.slice(0, 28),
    ].join(' '));
  }
  log('');
  log(`截图：${rows.length} 张 → ${path.relative(ROOT, OUT)}`);

  if (failures.length) {
    console.error(`\n体检失败 ${failures.length} 项：`);
    for (const item of failures) console.error(`  - ${item}`);
    process.exit(1);
  }
  log('体检通过：零横向溢出、侧栏/搜索/目录齐全、正文零未解析 Markdown。');
}

main().catch((error) => {
  console.error(`文档站截图失败：${error.stack || error.message}`);
  process.exit(1);
});
