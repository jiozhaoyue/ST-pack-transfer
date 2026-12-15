/**
 * 更新面板（原 changelog 面板）源码契约守卫。
 *
 * ## 为什么需要这个文件
 *
 * 2026-12-09 用户实测暴露两个**纯逻辑单测抓不到**的缺陷：
 * 1. 切「本地 Git ↔ 云 Git」后列表上方内容被吞、拉不回来；
 * 2. 切换后只剩旧提交，最新的划上去了回不去。
 *
 * 根因都在 DOM 运行时行为（分页游标沿用旧值 + 列表滚动位置未重置 +
 * 弹性子项无收缩约束），而当时全部测试都是纯函数单测，不可能覆盖到。
 *
 * 本文件用**源码契约**方式钉住这三处，防止回退。它不是端到端测试，
 * 但能在改动这段代码时立刻报警，而不是等用户实机踩到。
 *
 * 与之配套的实机验证仍是 CDP 全矩阵（`npm run e2e` / tooling/ui-cdp-*.cjs）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const INDEX = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const STYLE = readFileSync(new URL('../style.css', import.meta.url), 'utf8');

describe('切换数据源必须重置分页与滚动位置', () => {
  /** 抽出 switchSource 函数体，只在它内部断言，避免误判到别的函数。 */
  function switchSourceBody() {
    const start = INDEX.indexOf('async function switchSource(');
    expect(start, 'switchSource 必须存在').toBeGreaterThan(-1);
    /* 取到下一个顶层函数声明为止。 */
    const rest = INDEX.slice(start);
    const end = rest.indexOf('\n    }\n', rest.indexOf('updateListDisplay();'));
    return end > 0 ? rest.slice(0, end) : rest.slice(0, 2500);
  }

  it('切换源时把 currentOffset 归零（否则沿用旧游标，只剩后半段）', () => {
    const body = switchSourceBody();
    expect(body).toContain('currentOffset = 0');
  });

  it('切换源时重置列表滚动位置（否则停在旧位置，最新的拉不回来）', () => {
    const body = switchSourceBody();
    expect(body).toContain('scrollTop = 0');
  });

  it('两处重置必须都发生在 updateListDisplay() 之前或紧随其后（顺序不能丢）', () => {
    const body = switchSourceBody();
    const offsetIdx = body.indexOf('currentOffset = 0');
    const paintIdx = body.indexOf('updateListDisplay()');
    expect(offsetIdx).toBeGreaterThan(-1);
    expect(paintIdx).toBeGreaterThan(-1);
    /* 游标重置必须先于重绘，否则首屏仍按旧游标切片。 */
    expect(offsetIdx).toBeLessThan(paintIdx);
  });
});

describe('更新区块宿主不得被弹性布局压掉', () => {
  it('#upd-block-host 必须声明 flex:0 0 auto，禁止被压缩', () => {
    /* 踩过的形态：宿主作为 .changelog-modal-wrap 的弹性子项时未声明 flex，
       被其他子项挤压，表现为上方内容被吞且拉不回来。 */
    const rule = /#app\.app-container\s+#upd-block-host\s*\{([^}]*)\}/.exec(STYLE);
    expect(rule, '#upd-block-host 必须有显式样式规则').toBeTruthy();
    const decl = rule[1];
    expect(decl).toMatch(/flex\s*:\s*0\s+0\s+auto/);
  });

  it('列表容器仍是唯一滚动承担者（不得出现第二个 overflow:auto）', () => {
    /* 双滚动条会让「切源后拉不回去」更难定位；沿用既有单滚动约定。 */
    const listRule = /#app\.app-container\s+\.changelog-list\s*\{([^}]*)\}/.exec(STYLE);
    expect(listRule).toBeTruthy();
    expect(listRule[1]).toMatch(/overflow-y\s*:\s*auto/);
  });
});

describe('更新区块必须挂在列表之前', () => {
  it('body 里 upd-block-host 先于 changelog-toolbar', () => {
    const bodyStart = INDEX.indexOf("const body = '<div class=\"changelog-modal-wrap\">'");
    expect(bodyStart, '面板 body 拼装必须存在').toBeGreaterThan(-1);
    const snippet = INDEX.slice(bodyStart, bodyStart + 400);
    const updIdx = snippet.indexOf('upd-block-host');
    const toolbarIdx = snippet.indexOf('buildHeaderHtml()');
    expect(updIdx).toBeGreaterThan(-1);
    expect(toolbarIdx).toBeGreaterThan(-1);
    expect(updIdx).toBeLessThan(toolbarIdx);
  });
});

/**
 * 取出 openChangelog 函数体（按真实的函数边界切片）。
 *
 * 不能按固定字符数截断：该函数随迭代增长，固定窗口会在某次改动后
 * 悄悄把断言切到函数外面，测试变成假绿。
 */
function panelBody() {
  const start = INDEX.indexOf('function openChangelog(');
  expect(start, 'openChangelog 必须存在').toBeGreaterThan(-1);
  /* 下一个顶层函数声明即边界。 */
  const nextFn = INDEX.indexOf('\n  function maybeShowChangelog(', start);
  expect(nextFn, 'maybeShowChangelog 必须紧随其后').toBeGreaterThan(start);
  return INDEX.slice(start, nextFn);
}

describe('更新动作必须走插件内统一通道', () => {
  it('面板里不得直接 fetch /api/extensions/update', () => {
    /* 用户明令：所有扩展更新在插件里统一汇进 updateInstalledExtension 那条通道。
       面板自己打宿主端点会出现第二条更新路径，行为不一致。 */
    const panel = panelBody();
    expect(panel).not.toContain("'/api/extensions/update'");
    expect(panel).not.toContain('"/api/extensions/update"');
  });

  it('面板调用的是 actions.updateSelf（统一通道入口）', () => {
    expect(panelBody()).toContain('actions.updateSelf');
  });
});

describe('三档通道与领先落后必须来自纯逻辑模块', () => {
  it('面板从 update-check.js 引入 ring 与对比能力，不内联重复实现', () => {
    expect(INDEX).toMatch(/from '\.\/src\/core\/update-check\.js'/);
    for (const name of ['UPDATE_RINGS', 'compareCommits', 'describeUpdateStatus', 'footerLinkMeta']) {
      expect(INDEX).toContain(name);
    }
  });

  it('不得在面板内出现硬编码的仓库地址', () => {
    expect(panelBody()).not.toMatch(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/);
  });
});

describe('教程演示态必须允许只读打开设置并拦截设置写操作', () => {
  it('TUTORIAL_READONLY_ACTIONS 包含 settings 与 openIssueReporter', async () => {
    const { TUTORIAL_READONLY_ACTIONS } = await import('../src/ui/tutorial-guard.js');
    expect(TUTORIAL_READONLY_ACTIONS.has('settings')).toBe(true);
    expect(TUTORIAL_READONLY_ACTIONS.has('openIssueReporter')).toBe(true);
  });

  it('openSettingsAt 与 openChangelog 对教程态写操作均有 isTutorialMode 拦截', () => {
    const start = INDEX.indexOf('function openSettingsAt(');
    const end = INDEX.indexOf('\n  const lanActions =', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const settingsBlock = INDEX.slice(start, end);
    expect(settingsBlock).toContain('view.isTutorialMode');
    const panel = panelBody();
    expect(panel).toContain('view.isTutorialMode');
  });

  it('openChangelog 异常处理使用的 scrubUrlCredentials 已从 git-url.js 导入，避免 ReferenceError', () => {
    expect(INDEX).toMatch(/import\s*\{[^}]*\bscrubUrlCredentials\b[^}]*\}\s*from\s*['"]\.\/src\/core\/git-url\.js['"]/);
  });

  it('boot 作用域必须定义 const actions，防止 openChangelog 调用 actions.hostExtensionGit / actions.updateSelf 抛 ReferenceError', () => {
    expect(INDEX).toMatch(/\bconst actions = \{/);
    expect(INDEX).toContain('resolveSelfExtensionName');
    expect(INDEX).toContain('supportsNativeUpdate');
  });
});

describe('GitHub Pages 双站点自动部署契约（deploy.yml）', () => {
  const DEPLOY = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');

  it('Clear old deployments 与 Publish two active deployments 不得仅限 v* tag，每次部署均须同步更新双站点并仅保留 2 条 active', () => {
    expect(DEPLOY).not.toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(DEPLOY).toContain('Clear old deployments');
    expect(DEPLOY).toContain('Publish two active deployments');
    expect(DEPLOY).toContain('github-pages-docs');
  });
});
