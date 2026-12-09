/**
 * 扩展管理列表行布局契约守卫（机检）
 *
 * ## 为什么必须有这条守卫（用户 2026-12-09 明令）
 *
 * 用户原话：**「我让你不换行，不省略号……你要也要合理的换行……我没见过他们的大量空白的换行，这有什么意义」**
 *
 * 缺陷形态：`.ext-ext-row` 写成 `flex-wrap:wrap`，行内每个标签（复选、作者、版本徽标、
 * 来源标签、更新模式）都被挤到自己一行，行间塞满大片空白，一个扩展占三四行。
 *
 * 之前的单测全绿却查不出来，因为：
 * - `css-scope` 只校验作用域前缀，不管布局属性；
 * - `ui-viewport-guard` 只校验 mobile 下 `order` 顺序；
 * - 没有任何一条规则比对「行容器的 flex-wrap」与「该行是否单行呈现」。
 *
 * 本守卫把用户裁决落成可机检判据：
 * 1. 桌面态 `.ext-ext-row` 必须 `flex-wrap:nowrap`（行内元素不得被散开）；
 * 2. 该行**不得出现省略号截断**（`text-overflow:ellipsis`）；
 * 3. 该行内文本元素必须保留 `overflow-wrap`（放不下时可在自身内部合理折行）。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS = readFileSync(join(ROOT, 'style.css'), 'utf8');

/** 抽取某选择器（精确到选择器文本）的声明块正文；找不到返回空串。 */
function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g');
  const bodies = [];
  let m;
  while ((m = re.exec(CSS)) !== null) bodies.push(m[1]);
  return bodies.join('\n');
}

/** 桌面态（不带 [data-view="mobile"]）的扩展行主体。 */
function desktopRowBody() {
  const re = /#app\.app-container \.ext-ext-row\s*\{([^}]*)\}/g;
  let m;
  let body = '';
  while ((m = re.exec(CSS)) !== null) body += m[1] + '\n';
  return body;
}

describe('扩展管理列表行 · 布局契约（用户 2026-12-09 明令）', () => {
  it('桌面态扩展行必须是 nowrap：行内标签不得被 flex 散开到多行', () => {
    const body = desktopRowBody();
    expect(body).not.toBe('');
    expect(body).toMatch(/flex-wrap\s*:\s*nowrap/);
    /* 绝不能退回 wrap —— 那正是「大量空白换行」的成因。 */
    expect(body).not.toMatch(/flex-wrap\s*:\s*wrap/);
  });

  it('桌面态扩展行必须允许子项收缩（min-width:0），否则长文本会把行撑破', () => {
    expect(desktopRowBody()).toMatch(/min-width\s*:\s*0/);
  });

  it('扩展行内禁止省略号：不得用 text-overflow:ellipsis 藏内容', () => {
    /* 覆盖扩展行自身与它的 URL 子元素两处。 */
    const rowUrl = ruleBody('#app.app-container .ext-ext-row .ext-url');
    expect(rowUrl).not.toMatch(/text-overflow\s*:\s*ellipsis/);
    const remote = ruleBody('#app.app-container .ext-remote-url');
    expect(remote).not.toMatch(/text-overflow\s*:\s*ellipsis/);
    const repo = ruleBody('#app.app-container .ext-remote-url .ext-repo');
    expect(repo).not.toMatch(/text-overflow\s*:\s*ellipsis/);
  });

  it('扩展行 URL 必须能合理折行（overflow-wrap 存在，不靠藏字）', () => {
    const remote = ruleBody('#app.app-container .ext-remote-url');
    expect(remote).toMatch(/overflow-wrap\s*:\s*anywhere/);
  });

  it('手机态仍保留最多两行布局（与桌面 nowrap 互不干扰）', () => {
    const mobile = ruleBody('#app.app-container[data-view="mobile"] .ext-ext-row');
    expect(mobile).toMatch(/flex-wrap\s*:\s*wrap/);
  });
});
