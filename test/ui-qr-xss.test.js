/**
 * UI / QR / XSS 回归契约（2026-12-06）
 *
 * ## 为什么用「源码断言」而不是渲染断言
 *
 * `workbench-view.js` 是 9000+ 行、以字符串拼装标记的单文件视图；它的 XSS 风险点全部落在
 * **渲染处的插值**上，而这些函数是闭包内私有（未导出）。用源码断言把「必须转义 / 必须校验协议」
 * 钉在关键行上，能在任何人重新引入裸插值时立刻变红——这正是上一次审计漏掉的场景
 * （`dom-injection-guard:allow-file` 整文件豁免让守卫看不见内部）。
 *
 * 覆盖：
 *  1. `g.remoteUrl` 的 `href` 必须先过 `isSafeHttpUrl`（挡 `javascript:` / `data:`）
 *  2. `state.extServerError` 与扩展作用域列表必须经 `escapeHtml`
 *  3. `.lqe-*` 类名与 `style.css` 逐字对齐（此前视图输出 `.lq-error-*`，CSS 无对应规则）
 *  4. `gitStorageMode()` 缺省必须回退 `'browser'`（与设置 UI 「仅浏览器」一致）
 *  5. 扫码命中必须关层；控制器进入 fallback/error 必须隐藏 `<video>` 并解除 error 隐藏
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const viewSrc = read('src/ui/workbench-view.js');
const cssSrc = read('style.css');
const ctlSrc = read('src/ui/lan-scan-controller.js');

/** 取源码中包含 `needle` 的那一行（用于行级断言）。 */
function lineWith(src, needle) {
  const line = src.split(/\r?\n/).find((s) => s.includes(needle));
  if (line === undefined) throw new Error(`未找到包含 ${needle} 的行`);
  return line;
}

describe('workbench-view · 远程 URL 协议校验', () => {
  it('Git 可视化仓库链接必须先过 isSafeHttpUrl 再落 href', () => {
    expect(viewSrc).toContain("import { escapeHtml, isSafeHttpUrl } from './escape.js';");
    expect(viewSrc).toContain('const repoUrlSafe=isSafeHttpUrl(g.remoteUrl);');
    // 只有 safe 分支才允许出现 href
    const hrefLine = lineWith(viewSrc, 'git-viz-repo" href=');
    expect(hrefLine).toContain('escapeHtml(g.remoteUrl)');
    expect(hrefLine).not.toMatch(/href="'\+g\.remoteUrl/);
  });

  it('拒绝 javascript: / data: 时退化为无 href 的纯文本节点', () => {
    expect(viewSrc).toContain(": (g.remoteUrl?'<span class=\"git-viz-repo\" title=");
  });
});

describe('workbench-view · 未转义插值已补 escapeHtml', () => {
  it('服务端插件不可用原因（宿主返回文本）必须转义', () => {
    const line = lineWith(viewSrc, "extmgr.serverUnavailable");
    expect(line).toContain('escapeHtml(t(');
  });

  it('扩展作用域诊断（包内扩展名）必须转义', () => {
    for (const key of ['extmgr.scopeShadowedHint', 'extmgr.scopeBuiltinHint']) {
      const line = lineWith(viewSrc, key);
      expect(line).toContain('escapeHtml(t(');
    }
  });

  it('工作台不再保留第二份 escapeHtml 私有实现（单一真源）', () => {
    expect(viewSrc).not.toMatch(/function escapeHtml\(s\)\{/);
  });
});

describe('workbench-view · 队列失败详情类名与 CSS 对齐', () => {
  it('视图输出 .lqe-row / .lqe-k / .lqe-v / .lqe-hint', () => {
    expect(viewSrc).toContain('class="lqe-row \'+cls+\'"');
    expect(viewSrc).toContain('class="lqe-k"');
    expect(viewSrc).toContain('class="lqe-v"');
  });

  it('style.css 定义了同名规则（含行容器与整行建议）', () => {
    expect(cssSrc).toContain('#app.app-container .lq-error-box .lqe-row{');
    expect(cssSrc).toContain('#app.app-container .lq-error-box .lqe-k{');
    expect(cssSrc).toContain('#app.app-container .lq-error-box .lqe-v{');
    expect(cssSrc).toContain('#app.app-container .lq-error-box .lqe-row.lqe-hint{');
  });

  it('不再残留视图侧旧类名', () => {
    expect(viewSrc).not.toContain('class="lq-error-line');
  });
});

describe('workbench-view · 凭据存储缺省与设置 UI 一致', () => {
  it('缺省回退 browser（只有显式 server 才走服务端）', () => {
    const line = lineWith(viewSrc, 'function gitStorageMode()');
    expect(line).toContain("=== 'server' ? 'server' : 'browser'");
  });
});

describe('扫码闭环', () => {
  it('命中后立即关层（不再只 renderLan 留着全屏遮罩）', () => {
    const idx = viewSrc.indexOf('function handleLanScanHit(');
    expect(idx).toBeGreaterThan(-1);
    const body = viewSrc.slice(idx, idx + 1200);
    expect(body).toContain('finishLanScan();');
  });

  it('控制器进入 fallback / error 都隐藏 video（黑底不再盖住提示）', () => {
    const fallbackBody = ctlSrc.slice(ctlSrc.indexOf('function enterFallback('),
      ctlSrc.indexOf('function enterError('));
    expect(fallbackBody).toContain('setHidden(els.video, true)');
    const errorBody = ctlSrc.slice(ctlSrc.indexOf('function enterError('),
      ctlSrc.indexOf('/** 归一化码文本'));
    expect(errorBody).toContain('setHidden(els.video, true)');
    expect(errorBody).toContain('setHidden(els.error, false)');
  });

  it('读图异常必须解除 error 的 hidden（否则用户看不到原因）', () => {
    const body = ctlSrc.slice(ctlSrc.indexOf('async function handleImageFile('),
      ctlSrc.indexOf('/* ── 摄像头通道 ── */'));
    expect(body).toContain('setHidden(els.error, false)');
  });

  it('CSS：video 压到 z-index:0，错误条与兜底区抬到 z-index:2', () => {
    expect(cssSrc).toContain('#app.app-container .scan-overlay video{position:absolute;inset:0;z-index:0;');
    const err = lineWith(cssSrc, '.scan-overlay .lan-scan-error{');
    expect(err).toContain('z-index:2');
    const fb = lineWith(cssSrc, '.scan-overlay .lan-scan-fallback{');
    expect(fb).toContain('z-index:2');
  });

  it('CSS：状态条允许换行，短屏横屏不裁顶', () => {
    const status = cssSrc.slice(cssSrc.indexOf('#app.app-container .scan-status{'),
      cssSrc.indexOf('#app.app-container .scan-status[data-state="hit"]'));
    expect(status).toContain('white-space:normal');
    expect(cssSrc).toMatch(/@media \(max-height:520px\)\{[\s\S]{0,600}margin:auto 0/);
  });
});

describe('CSS · 布局修复回归', () => {
  it('.transfer-subbar .segmented 不再被 max-width:100% 压扁', () => {
    const line = lineWith(cssSrc, '.transfer-subbar .segmented{');
    expect(line).not.toContain('max-width:100%');
  });

  it('触屏 .help-btn 保持正方形（宽高同步 32px）', () => {
    expect(cssSrc).toContain('#app.app-container .help-btn{width:32px;height:32px;min-height:32px !important}');
  });
});
