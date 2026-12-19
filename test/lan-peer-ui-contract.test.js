/**
 * 局域网对等互传 UI 分离与更新中心零空腔契约守卫。
 *
 * 锁定两类易回退的 UI 缺陷：
 * 1. 局域网互传输入框仅用于粘贴对方回执码/互联码，本机生成的互联码必须展示在
 *    独立只读卡片 `#lan-peer-code-card`（`#lan-peer-code-text`）中，严禁回写 `#lan-peer-input`。
 * 2. 检查更新状态区禁止渲染空容器造成空腔，样式必须声明 `:empty{display:none}`，
 *    且 `actions.updateSelf` 必须消费 `targetRef`/`targetTag` 使三档轨道切换真实生效。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const TEMPLATE = readFileSync(new URL('../src/ui/workbench-template.js', import.meta.url), 'utf8');
const VIEW = readFileSync(new URL('../src/ui/workbench-view.js', import.meta.url), 'utf8');
const INDEX = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const STYLE = readFileSync(new URL('../style.css', import.meta.url), 'utf8');

describe('局域网对等互传：互联码独立外显 + 纯回执码输入框', () => {
  it('模板包含独立只读互联码卡片 #lan-peer-code-card 与 #lan-peer-code-text（非 input/textarea）', () => {
    expect(TEMPLATE).toContain('id="lan-peer-code-card"');
    expect(TEMPLATE).toMatch(/<div[^>]*id="lan-peer-code-text"[^>]*>/);
    expect(TEMPLATE).not.toMatch(/<(?:input|textarea)[^>]*id="lan-peer-code-text"/);
  });

  it('输入行包含纯回执码输入框 #lan-peer-input 与紧邻的确认连接按钮 #lan-peer-btn-connect', () => {
    const rowMatch = /<div class="lan-peer-input-row">([\s\S]*?)<\/div>/.exec(TEMPLATE);
    expect(rowMatch, 'lan-peer-input-row 必须存在').toBeTruthy();
    expect(rowMatch[1]).toContain('id="lan-peer-input"');
    expect(rowMatch[1]).toContain('id="lan-peer-btn-connect"');
  });

  it('renderLan 不再把 P.code 写回 #lan-peer-input，且复制按钮读取 state.lan.peer.code', () => {
    const renderStart = VIEW.indexOf('if (!isPeerConnected) {');
    expect(renderStart).toBeGreaterThan(-1);
    const renderSnippet = VIEW.slice(renderStart, renderStart + 900);
    expect(renderSnippet).toContain("getElementById('lan-peer-code-text')");
    expect(renderSnippet).not.toContain('inputEl.value = P.code');

    const copyStart = VIEW.indexOf("getElementById('lan-peer-btn-copy')?.addEventListener('click'");
    expect(copyStart).toBeGreaterThan(-1);
    const copySnippet = VIEW.slice(copyStart, copyStart + 350);
    expect(copySnippet).toContain('state.lan?.peer?.code');
    expect(copySnippet).not.toContain("getElementById('lan-peer-input')?.value");
  });
});

describe('更新中心：零空腔样式与真实分轨更新执行', () => {
  it('style.css 对状态/提示/详情容器声明 :empty{display:none}', () => {
    expect(STYLE).toMatch(/\.upd-compare:empty[\s\S]*display\s*:\s*none/);
    expect(STYLE).toMatch(/\.upd-callout:empty[\s\S]*display\s*:\s*none/);
  });

  it('actions.updateSelf 透传 targetRef/targetTag 使三档轨道真正控制目标版本', () => {
    const start = INDEX.indexOf('updateSelf: async (opts = {}) => {');
    expect(start).toBeGreaterThan(-1);
    const snippet = INDEX.slice(start, start + 1400);
    expect(snippet).toContain('opts?.targetRef');
    expect(snippet).toContain('branch: targetRef, ref: targetRef');
  });
});
