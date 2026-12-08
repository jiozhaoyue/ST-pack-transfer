import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  TUTORIAL_GUARD_POLICY,
  TUTORIAL_KINDS,
  tutorialGuardNotice,
  tutorialPolicyFor,
  wrapWithTutorialGuard,
} from '../src/ui/tutorial-guard.js';
import { resolveFeedbackChannels, resolveDocsUrl } from '../src/core/upstream-resolver.js';

const view = readFileSync(new URL('../src/ui/workbench-view.js', import.meta.url), 'utf-8');
const tpl = readFileSync(new URL('../src/ui/workbench-template.js', import.meta.url), 'utf-8');
const css = readFileSync(new URL('../style.css', import.meta.url), 'utf-8');
const indexJs = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');

describe('失败三联引导与诊断可视化（UI 契约）', () => {
  it('失败详情块展示结构化六字段：阶段 / 错误码 / 关联 ID / 原因 / 条目 / 建议', () => {
    // 六个 key 必须都出现在错误框渲染里，缺一个就等于用户拿不到该维度信息。
    for (const key of ['taskq.failStage', 'taskq.failCode', 'taskq.failCorrelationId', 'taskq.failReason', 'taskq.failEntry', 'taskq.failHint']) {
      expect(view, key).toContain(key);
    }
    // 原始明细（排障真源）也必须进错误框，而不是只留在日志里。
    expect(view).toContain("'lqe-detail'");
  });

  it('错误框提供「复制完整诊断」入口，且复制内容来自渲染期生成的 .lqe-raw', () => {
    expect(view).toContain('data-lqcopy');
    expect(view).toContain('lqe-raw');
    // 复制实现必须走剪贴板 + 失败提示，禁止静默失败。
    expect(view).toContain('copyDiagnostic');
    expect(view).toContain('toast.copyFailed');
  });

  it('队列快照整体透传结构化诊断字段（不得在快照处丢弃）', () => {
    for (const field of ['errorStage', 'errorCode', 'errorReason', 'errorHint', 'errorEntry', 'errorDetail', 'errorHelpTopic', 'errorDocSlug', 'errorSuggestLog', 'correlationId']) {
      expect(indexJs, field).toContain(field);
    }
    // 队列 job 失败时必须带上 correlationId 交给 diagnoseJobError。
    expect(indexJs).toContain('correlationId: job.correlationId');
  });

  it('三联引导三项入口齐备：帮助 / 文档 / 看日志', () => {
    expect(view).toContain("data-fguide=\"help\"");
    expect(view).toContain("data-fguide=\"docs\"");
    expect(view).toContain("data-fguide=\"log\"");
  });

  it('文档地址不得硬编码主机名，必须经 core 的 resolveDocsUrl 派生', () => {
    expect(view).toContain('resolveDocsUrl');
    // UI 文件里不允许出现 GitHub Pages 主机名（零硬编码）。
    expect(view).not.toMatch(/jiozhaoyue\.github\.io/);
    expect(tpl).not.toMatch(/jiozhaoyue\.github\.io/);
    // 反馈渠道同样禁止硬编码 Discord 主机名。
    expect(view).not.toMatch(/discord\.com/);
  });

  it('「看日志」必须真的定位到该关联 ID（过滤 + 高亮 + 可清除）', () => {
    expect(view).toContain('focusLogByCorrelation');
    expect(view).toContain('logFocus');
    expect(view).toContain('is-focus');
    expect(view).toContain('clearLogFocus');
    // 隐藏态必须可解释、可退出。
    expect(tpl).toContain('id="log-focus-bar"');
  });

  it('日志面板只有唯一导出入口（工具栏 #log-export，走脱敏导出）+ 一个反馈页脚', () => {
    /* 2026-12-08 用户明令：导出入口「能一套就一套」。
       工具栏 #log-export 就是唯一入口，且它走 logger.exportText()（硬走 buildExportText(true) 脱敏）。
       页脚不得再放第二个导出按钮（历史事故：#log-export-redacted 与工具栏重复）。 */
    expect(tpl).toContain('id="log-export"');
    expect(tpl).not.toContain('id="log-export-redacted"');
    // 全模板只允许一个 log-export* 按钮。
    expect(tpl.match(/id="log-export[^"]*"/g) || []).toHaveLength(1);
    expect(tpl).toContain('id="log-feedback"');
    expect(tpl).toContain('id="log-feedback-channels"');
    // 页脚保留「先导出再反馈」的短引导，且不再承载第二个导出控件。
    expect(tpl).toContain('log.feedbackLead');
    // 页脚只能出现一次，防止重复按钮（铁律：禁重复语义按钮）。
    expect(tpl.match(/id="log-feedback"/g)).toHaveLength(1);
    // 唯一入口确实调 logger 的脱敏导出。
    expect(view).toContain("logger.exportText");
    expect(view).toContain("getElementById('log-export')");
  });

  it('富结构提示支持原因 + 怎么办 + 三联引导，并且可关闭', () => {
    expect(view).toContain('showRichToast');
    expect(view).toContain('is-rich');
    expect(view).toContain('ts-hint');
    expect(view).toContain('data-toastclose');
    // 有引导入口时不自动消失，否则「怎么办」来不及点。
    expect(view).toMatch(/不自动消失/);
  });

  it('首帧 active 态与 state.logLevels 默认值一致（WARN + ERROR），SUCCESS 不得预置 active', () => {
    const block = tpl.slice(tpl.indexOf('id="log-toolbar"'), tpl.indexOf('id="log-body"'));
    expect(block).toBeTruthy();
    const activeLevels = [...block.matchAll(/data-level="(\w+)"[^>]*class="[^"]*active|class="log-level-btn active" data-level="(\w+)"/g)]
      .map((m) => m[1] || m[2]);
    expect(activeLevels).toEqual(['WARN', 'ERROR']);
  });

  it('日志/队列三态仍只有一个滚动容器（日志正文与队列列表各自独立，不缺 hidden 规则）', () => {
    expect(css).toContain('#app.app-container .log-queue-pane{min-height:0;overflow:hidden}');
    expect(css).toContain('#app.app-container .log-pane[hidden]{display:none !important}');
  });

  it('新增样式全部挂在 #app.app-container 作用域内（CSS 作用域铁律）', () => {
    for (const selector of ['.fguide-btn', '.log-focus-bar', '.log-feedback', '.toast.is-rich', '.lqe-acts']) {
      const re = new RegExp(`#app\\.app-container[^{]*\\${selector}`);
      expect(css, selector).toMatch(re);
    }
  });

  it('视图里用到的每个标识符都在 import 中（防「运行时才炸」的漏导入）', () => {
    /* 真实事故：`resolveGuideDocsUrl` 用了 `getLocale()`，但 import 只写了 `{ hasKey, t }`。
       单元测试全绿、构建也通过，直到无头 Chromium 真机跑业务才抛
       `ReferenceError: getLocale is not defined`——整条失败引导链当场断掉。
       这里对新增依赖做静态核对，把这类漏导入挡在提交前。 */
    const importBlock = view.slice(0, view.indexOf('export function createWorkbenchView'));
    /* 必须是「import 行里真实出现」的符号——别名/重导出不算。
       2026-12-08 追加 tutorialActionName / TUTORIAL_READONLY_ACTIONS / TUTORIAL_KINDS：
       它们从 tutorial-guard.js 单点导入，漏一个就会在教程点按时抛 ReferenceError。 */
    for (const symbol of ['getLocale', 'hasKey', 'resolveDocsUrl', 'resolveFeedbackChannels', 'formatTimestamp', 'wrapWithTutorialGuard', 'resolveDocsBase', 'tutorialActionName', 'TUTORIAL_READONLY_ACTIONS', 'TUTORIAL_KINDS', 'usageBarModel']) {
      expect(importBlock, symbol).toContain(symbol);
      /* 必须在 import 语句里出现，而不是只出现在注释中。
         注意本仓 import 是多行花括号块（`import {\n  a,\n  b,\n} from ...`），
         不能只筛「以 import 开头」的单行——那会把块内符号全部误判为漏导入。 */
      const importRegion = importBlock.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const importStatements = importRegion.match(/import[\s\S]*?from\s*['"][^'"]+['"]/g) || [];
      expect(importStatements.some((stmt) => stmt.includes(symbol)), `${symbol} 未被 import`).toBe(true);
    }
  });

  it('三态循环序列为 closed → half → full → closed（点击进度条）', () => {
    /* 序列由 `cycleLogView` 决定：closed→half、half→full、full→closed。
       这里静态核对三条分支都在，且 half 会强制切到队列页签。 */
    const cycle = view.slice(view.indexOf('const cycleLogView'), view.indexOf('progressBar.addEventListener(\'keydown\''));
    expect(cycle).toContain("state.logExpand==='closed'");
    expect(cycle).toContain("? (state.pane==='workbench'?'half':'full')");
    expect(cycle).toContain("(state.logExpand==='half'?'full':'closed')");
    /* 半展开必须默认选中队列（否则半展开显示日志，与「三态」契约不符）。 */
    expect(view).toContain("state.logTab='queue'");
  });

  it('文档入口在无仓库坐标时仍可用（走 core 权威部署站基址，不留空按钮）', () => {
    /* 真实事故：离线 / 宿主内嵌 / 无 Git remote 时 coordinates 为空，
       早先实现直接返回空串 ⇒ 「文档」按钮整颗消失，用户少一条出路。
       现在必须有第二级兜底：core 的 `resolveDocsBase('')`。 */
    expect(view).toContain('resolveDocsBase');
    const resolver = view.slice(view.indexOf('function resolveGuideDocsUrl'), view.indexOf('function guideDocsCoords'));
    expect(resolver).toContain('resolveDocsBase');
    /* 兜底也必须经过 resolveDocsUrl（禁止自己拼主机名）。 */
    expect(resolver).toContain('resolveDocsUrl');
  });
});

describe('教程演示模式守卫策略表', () => {
  it('写操作一律登记为 blocked，只读入口登记为 demo', () => {
    for (const key of ['generate', 'restore', 'fetch', 'deleteSelected', 'installExtensions', 'issueSubmit']) {
      expect(tutorialPolicyFor(key).kind, key).toBe(TUTORIAL_KINDS.BLOCKED);
    }
    for (const key of ['selectPackage', 'switchTarget', 'openLog']) {
      expect(tutorialPolicyFor(key).kind, key).toBe(TUTORIAL_KINDS.DEMO);
    }
  });

  it('未登记动作按 blocked 处理并给通用引导（不静默）', () => {
    const policy = tutorialPolicyFor('someNewActionNobodyRegistered');
    expect(policy.kind).toBe(TUTORIAL_KINDS.BLOCKED);
    expect(policy.known).toBe(false);
    expect(policy.helpTopic).toBeTruthy();
    expect(policy.docSlug).toBeTruthy();
  });

  it('拦截提示必须说出动作名 + 怎么办，并且不是故障（无 error、无看日志）', () => {
    const dict = {
      'tutorial.act.generate': '生成导出包',
      'tutorial.guard.blockedMsg': '{action}：需要真实环境',
      'tutorial.guard.blockedHint': '先点右上角「退出教程」再执行',
      'tutorial.guard.demoMsg': '{action}：已在教程里演练',
      'tutorial.guard.demoHint': '继续点着学即可，不写真实数据',
    };
    const notice = tutorialGuardNotice({
      action: 'generate',
      t: (key) => dict[key] || key,
      hasKey: (key) => Object.prototype.hasOwnProperty.call(dict, key),
    });
    // 动作名必须来自专属标签键，不是「教程演示模式」横幅占位。
    expect(notice.actionName).toBe('生成导出包');
    expect(notice.msg).toContain('生成导出包');
    expect(notice.msg).toContain('需要真实环境');
    expect(notice.hint).toContain('退出教程');
    // 教程提示不是程序崩溃：不得是 error 等级，也不得挂「查看日志」。
    expect(notice.level).not.toBe('error');
    expect(notice.suggestLog).toBe(false);
    // 一条提示里只出现一次动作名，禁止同一个词重复两三遍。
    expect(notice.msg.split('生成导出包')).toHaveLength(2);
    expect(notice.msg).not.toContain('教程演示模式');
    expect(notice.hint).not.toContain('教程演示模式');
    expect(notice.helpTopic).toBe('chart');
    expect(notice.docSlug).toBe('convert');
  });

  it('演练动作与需真实环境的动作给不同文案（清晰分流）', () => {
    const dict = {
      'tutorial.act.selectPackage': '选择数据包',
      'tutorial.act.generate': '生成导出包',
      'tutorial.guard.blockedMsg': '{action}：需要真实环境',
      'tutorial.guard.blockedHint': '先退出教程',
      'tutorial.guard.demoMsg': '{action}：已在教程里演练',
      'tutorial.guard.demoHint': '继续点着学',
    };
    const t = (key) => dict[key] || key;
    const hasKey = (key) => Object.prototype.hasOwnProperty.call(dict, key);
    const demo = tutorialGuardNotice({ action: 'selectPackage', t, hasKey });
    const blocked = tutorialGuardNotice({ action: 'generate', t, hasKey });
    expect(demo.kind).toBe(TUTORIAL_KINDS.DEMO);
    expect(blocked.kind).toBe(TUTORIAL_KINDS.BLOCKED);
    expect(demo.msg).not.toBe(blocked.msg);
    expect(demo.msg).toContain('演练');
    expect(blocked.msg).toContain('真实环境');
  });

  it('策略表每个动作都有专属标签键，且两份词典都有该键（禁止回退横幅短名）', async () => {
    const { TUTORIAL_EXTRA_LABELS, labelKeyFor, tutorialActionFallbackName } =
      await import('../src/ui/tutorial-guard.js');
    const zh = (await import('../src/i18n/locales/zh-CN.js')).default;
    const en = (await import('../src/i18n/locales/en-US.js')).default;
    const actions = new Set([
      ...Object.keys(TUTORIAL_GUARD_POLICY),
      ...Object.keys(TUTORIAL_EXTRA_LABELS),
    ]);
    expect(actions.size).toBeGreaterThan(50);
    for (const action of actions) {
      const key = labelKeyFor(action);
      expect(key, `${action} 缺标签键`).not.toBe('tutorial.modeBannerShort');
      expect(zh[key], `zh 缺 ${key}`).toBeTruthy();
      expect(en[key], `en 缺 ${key}`).toBeTruthy();
      // 标签不得是空串，也不得直接等于 key（等于 key 说明没翻译）。
      expect(zh[key]).not.toBe(key);
      expect(en[key]).not.toBe(key);
    }
    // 词典漏键时的兜底必须是动作自己的名字，不是横幅词。
    expect(tutorialActionFallbackName('lanSend')).toBe('Lan Send');
  });

  it('包装器：只读动作透传，写动作被拦截且给出富结构提示', () => {
    const calls = [];
    const wrapped = wrapWithTutorialGuard(
      { generate: () => 'real-generate', onProgress: () => 'real-progress' },
      {
        t: (key) => key,
        notify: (notice) => calls.push(notice),
        isReadOnly: (key) => key === 'onProgress',
      },
    );
    expect(wrapped.onProgress()).toBe('real-progress');
    expect(wrapped.generate()).toBeUndefined();
    expect(calls).toHaveLength(1);
    /* 教程提示不得是 error：红框双描边会被误读成程序崩溃（2026-12-08 实机截图事故）。 */
    expect(calls[0].level).not.toBe('error');
    expect(calls[0].suggestLog).toBe(false);
    // 动作名走专属标签（t 未命中时退化为动作自己的可读名），不再是横幅短名。
    expect(calls[0].actionName).toBe('Generate');
    /* 模板键本身没被翻译时（这里 t 是恒等函数），插值项仍必须替换成动作名，
       不能把 `{action}` 原样留在提示里。 */
    expect(calls[0].msg).not.toContain('{action}');
  });

  it('策略表键名与动作名逐字一致（禁止数字前缀与内部缩写）', () => {
    for (const key of Object.keys(TUTORIAL_GUARD_POLICY)) {
      expect(key).toMatch(/^[a-z][A-Za-z]*$/);
    }
  });
});

describe('反馈渠道解析（零硬编码）', () => {
  it('有坐标时 GitHub Issue 渠道由坐标派生，地址不含硬编码常量', () => {
    const out = resolveFeedbackChannels({ coords: { upstream: { owner: 'foo', repo: 'bar' } } });
    const issue = out.channels.find((c) => c.kind === 'github-issue');
    expect(issue).toBeTruthy();
    expect(issue.url).toBe('https://github.com/foo/bar/issues');
    expect(issue.provenance).toBe('derived');
  });

  it('无坐标时 derived 渠道 url 为空串，UI 据此隐藏（不造假链接）', () => {
    const out = resolveFeedbackChannels({ coords: null });
    for (const ch of out.channels) {
      if (ch.provenance === 'unavailable') expect(ch.url).toBe('');
    }
  });

  it('渠道文案走 i18n key，不携带自然语言字段', () => {
    const out = resolveFeedbackChannels({ coords: { upstream: { owner: 'a', repo: 'b' } } });
    for (const ch of out.channels) {
      expect(ch.labelKey).toMatch(/^kb\.channel\.[a-z-]+\.label$/);
      expect(ch.summaryKey).toMatch(/^kb\.channel\.[a-z-]+\.summary$/);
      expect(ch.label).toBeUndefined();
    }
  });

  it('override 覆盖后 provenance 如实标注为 override', () => {
    const out = resolveFeedbackChannels({
      coords: { upstream: { owner: 'a', repo: 'b' } },
      override: { 'community-post': 'https://example.invalid/post' },
    });
    const hit = out.channels.find((c) => c.id === 'community-post');
    if (hit) {
      expect(hit.url).toBe('https://example.invalid/post');
      expect(hit.provenance).toBe('override');
    }
  });

  it('resolveDocsUrl 拒绝非法 slug 与路径穿越', () => {
    expect(resolveDocsUrl('', { coords: { owner: 'a', repo: 'b' } })).toBe('');
    expect(resolveDocsUrl('../etc/passwd', { coords: { owner: 'a', repo: 'b' } })).toBe('');
    expect(resolveDocsUrl('queue-and-logs', { coords: { owner: 'a', repo: 'b' } }))
      .toBe('https://a.github.io/b/queue-and-logs.html');
    expect(resolveDocsUrl('queue-and-logs', { coords: { owner: 'a', repo: 'b' }, lang: 'en' }))
      .toBe('https://a.github.io/b/queue-and-logs.en.html');
  });
});
