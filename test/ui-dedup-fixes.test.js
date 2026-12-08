import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  usageBarModel,
  usageStackHtml,
  usageLegendHtml,
  usageFillHtml,
  usageBarIsEmpty,
  usageColorClass,
} from '../src/ui/usage-bar.js';
import { buildUsageBarModel } from '../src/core/chart-model.js';

const view = readFileSync(new URL('../src/ui/workbench-view.js', import.meta.url), 'utf-8');
const tpl = readFileSync(new URL('../src/ui/workbench-template.js', import.meta.url), 'utf-8');
const css = readFileSync(new URL('../style.css', import.meta.url), 'utf-8');
const MB = 1024 * 1024;

/* 2026-12-08 四项实证缺陷的回归守卫：日志面板重复导出、教程守卫三遍文案与叠压、
   三处占用条各算一套、390px 三联按钮折行。每条都对应实机截图证据。 */
describe('占用条单一真源（src/ui/usage-bar.js → buildUsageBarModel）', () => {
  it('usageBarModel 就是 core 的同构模型，不做二次换算', () => {
    const items = [{ id: 'a', bytes: 30 * MB }, { id: 'b', bytes: 20 * MB }];
    const options = { totalBytes: 100 * MB, minSegmentPct: 0.6 };
    expect(usageBarModel(items, options)).toEqual(buildUsageBarModel(items, options));
  });

  it('极小项最小宽度兜底 + 剩余段都由模型给出，渲染层不再算比例', () => {
    const model = usageBarModel(
      [{ id: 'big', label: 'big', bytes: 999 * MB }, { id: 'tiny', label: 'tiny', bytes: 1024 }],
      { totalBytes: 1000 * MB, minSegmentPct: 1 },
    );
    const tiny = model.segments.find((s) => s.id === 'tiny');
    expect(tiny.pct).toBeGreaterThanOrEqual(1);
    expect(tiny.exactPct).toBeLessThan(0.01);
    expect(model.segments.some((s) => s.kind === 'remainder')).toBe(true);
    const html = usageStackHtml(model, { sizeOf: (b) => String(b) });
    expect(html).toContain('data-seg-kind="remainder"');
    expect(html).toContain('is-remainder');
    /* 999MiB/1000MiB ≈ 99.9% ⇒ 模型按真实占比判 danger（不是 ok）。
       这里断言的是「分级来自真实占比」，不是某个固定档位。 */
    expect(html).toContain('data-level="danger"');
  });

  it('全部未勾选 = 空态（有可读引导，不是一条 100% 灰条）', () => {
    const model = usageBarModel([], { totalBytes: 100 * MB });
    expect(usageBarIsEmpty(model)).toBe(true);
    expect(model.segments).toEqual([]);
    const model2 = usageBarModel([{ id: 'x', bytes: 0 }], { totalBytes: 100 * MB });
    expect(usageBarIsEmpty(model2)).toBe(true);
    expect(usageBarIsEmpty(usageBarModel([{ id: 'y', bytes: MB }], { totalBytes: 100 * MB }))).toBe(false);
  });

  it('告警配色按真实占比分级（ok / warn / danger），与视觉放大无关', () => {
    const level = (usedMb) => usageBarModel([{ id: 'u', bytes: usedMb * MB }], { totalBytes: 100 * MB }).level;
    expect(level(10)).toBe('ok');
    expect(level(85)).toBe('warn');
    expect(level(97)).toBe('danger');
    const warnHtml = usageFillHtml(usageBarModel([{ id: 'u', bytes: 85 * MB }], { totalBytes: 100 * MB }));
    expect(warnHtml).toContain('data-level="warn"');
  });

  it('调色板类名与 style.css 的 .vc-c1..12 对齐（不新增硬编码色值）', () => {
    expect(usageColorClass(1)).toBe('vc-c1');
    expect(usageColorClass(12)).toBe('vc-c12');
    expect(usageColorClass(13)).toBe('vc-c1');
    for (let i = 1; i <= 12; i += 1) {
      expect(css).toContain(`#app.app-container .vc-c${i}{--vc:var(--vc-c${i})}`);
    }
  });

  it('图例点击联动：每项带 data-legend-seg，段带 data-seg-id（同源 id）', () => {
    const model = usageBarModel(
      [{ id: 'chats', label: '聊天', bytes: 6 * MB }, { id: 'cards', label: '角色卡', bytes: 4 * MB }],
      { totalBytes: 100 * MB },
    );
    const legend = usageLegendHtml(model, { labelOf: (s) => s.label });
    expect(legend).toContain('data-legend-seg="chats"');
    expect(legend).toContain('data-legend-seg="cards"');
    const stack = usageStackHtml(model);
    expect(stack).toContain('data-seg-id="chats"');
    expect(stack).toContain('data-seg-id="cards"');
  });
});

describe('三处占用条确实消费统一辅助（禁止各算一套）', () => {
  it('视图导入并调用 usageBarModel / usageStackHtml / usageLegendHtml / usageFillHtml', () => {
    for (const symbol of ['usageBarModel', 'usageStackHtml', 'usageLegendHtml', 'usageFillHtml', 'usageBarIsEmpty']) {
      expect(view, symbol).toContain(symbol);
    }
    // 三处入口都接上了。
    expect(view).toContain("getElementById('quota-head')");
    expect(view).toContain("getElementById('si-bar')");
    expect(view).toContain('function volChartHtml');
    // 旧的三套自算百分比实现必须清零（否则又是第二真源）。
    expect(view).not.toContain('stackSegments(entries)');
    expect(view).not.toContain('const p = total ? it.mb/total*100 : 0;');
  });

  it('用量条样式集中在 .usage-* 一处（作用域仍在 #app.app-container 下）', () => {
    for (const sel of ['.usage-fill', '.usage-stack', '.usage-seg', '.usage-legend', '.usage-legend-dot']) {
      const re = new RegExp(`#app\\.app-container[^{]*\\${sel}`);
      expect(css, sel).toMatch(re);
    }
  });
});

describe('日志面板唯一导出入口（不重复建按钮）', () => {
  it('模板只有一个 log-export 按钮，且页脚不再有第二个导出控件', () => {
    expect(tpl.match(/id="log-export[^"]*"/g) || []).toHaveLength(1);
    expect(tpl).toContain('id="log-export"');
    expect(tpl).not.toContain('log-export-redacted');
    expect(tpl).toContain('log.feedbackLead');
  });

  it('视图里没有对已删按钮的残留绑定', () => {
    expect(view).not.toContain('log-export-redacted');
    expect(view).toContain("getElementById('log-export')");
  });

  it('唯一入口走脱敏导出（logger.exportText → buildExportText(true)）', () => {
    const logger = readFileSync(new URL('../src/core/logger.js', import.meta.url), 'utf-8');
    expect(logger).toMatch(/exportText\(\)\s*\{\s*return buildExportText\(true\)/);
    // 视图的 exportLog 必须用 logger.exportText，不得改用 exportRaw。
    expect(view).toContain('logger.exportText');
    expect(view).not.toContain('logger.exportRaw');
  });
});

describe('390px 三联按钮单行不折行 + 教程叠压互斥', () => {
  it('fguide 容器禁换行，手机档再收紧间距与内边距', () => {
    expect(css).toMatch(/#app\.app-container \.fguide\{[^}]*flex-wrap:nowrap/);
    expect(css).toMatch(/#app\.app-container \.fguide-btn\{[^}]*white-space:nowrap/);
    expect(css).toMatch(/#app\.app-container\[data-view="mobile"\] \.fguide-btn\{[^}]*font-size:9\.5px/);
  });

  it('三枚按钮文案是短名，完整含义留在 title / aria', () => {
    const zh = readFileSync(new URL('../src/i18n/locales/zh-CN.js', import.meta.url), 'utf-8');
    const en = readFileSync(new URL('../src/i18n/locales/en-US.js', import.meta.url), 'utf-8');
    for (const dict of [zh, en]) {
      expect(dict).toContain("'guide.short.help'");
      expect(dict).toContain("'guide.short.docs'");
      expect(dict).toContain("'guide.short.log'");
    }
    // 短名长度必须 ≤ 3 个字符（中文）/ 4 个字符（英文词），否则 390px 会挤。
    expect(zh).toMatch(/'guide\.short\.docs':\s*'文档'/);
    expect(zh).toMatch(/'guide\.short\.log':\s*'日志'/);
  });

  it('.toast.is-rich 保留 pre-line（禁止 normal 吞掉 \\n）', () => {
    expect(css).toMatch(/\.toast\.is-rich\{[^}]*white-space:pre-line/);
    expect(css).not.toMatch(/\.toast\.is-rich\{[^}]*white-space:normal/);
  });

  it('教程浮层显隐判据是 .open 类，toast 与 showRichToast 都据此抑制', () => {
    // 关键：不能用 hidden 属性判定（该节点从来没有 hidden，会恒为 true 误杀所有 toast）。
    expect(view).toContain('function tutorialOverlayOpen()');
    expect(view).toContain("classList.contains('open')");
    const toastFn = view.slice(view.indexOf('function toast(input)'), view.indexOf('function showRichToast'));
    expect(toastFn).toContain('tutorialOverlayOpen()');
    const richFn = view.slice(view.indexOf('function showRichToast'), view.indexOf('function bindRichToastActions'));
    expect(richFn).toContain('tutorialOverlayOpen()');
    // 开教程先清顶部提示。
    const openFn = view.slice(view.indexOf('function openTutorial()'), view.indexOf('function closeTutorial()'));
    expect(openFn).toContain('hideRichToast()');
    expect(openFn).toContain('hideTutorialInlineNotice()');
  });

  it('教程守卫提示内联渲染在卡片里，且没有 error 等级与「查看日志」按钮', () => {
    expect(tpl).toContain('id="tutorial-notice"');
    expect(tpl).toContain('data-tutorial-backdrop="1"');
    const inline = view.slice(
      view.indexOf('function showTutorialInlineNotice'),
      view.indexOf('function demoTutorialActions'),
    );
    expect(inline).toContain("getElementById('tutorial-notice')");
    expect(inline).not.toContain("level:'error'");
    // 守卫提示对象显式关闭故障入口。
    const guard = readFileSync(new URL('../src/ui/tutorial-guard.js', import.meta.url), 'utf-8');
    expect(guard).toContain('suggestLog: false');
    expect(guard).not.toContain("level: 'error'");
    // failureGuideHtml 必须真的支持关掉「查看日志」。
    expect(view).toContain('const suggestLog = opts.suggestLog !== false;');
    expect(view).toContain('if (suggestLog) {');
  });

  it('遮罩接管命中测试，弹窗开着时点背景不会穿透到工作台', () => {
    expect(css).toMatch(/#st-pt-tutorial-overlay \.tutorial-backdrop\{[^}]*pointer-events:auto/);
    expect(css).toMatch(/#st-pt-tutorial-overlay \.tutorial-card\{z-index:2\}/);
  });

  it('open 态 overlay 自身 pointer-events:auto（防选目标态点击穿透，实机 P0）', () => {
    /* 回归：实测 CDP 读到 overlay 自身 computed pointer-events 仍是 none，
       选目标态点背景会穿透到工作台并触发背后的动作/提示。
       只有把 open 态的自己设成 auto 才真正拦住，子元素 backdrop 的 auto 不够。 */
    expect(css).toMatch(/#st-pt-tutorial-overlay\.open\{[^}]*pointer-events:auto/);
  });

  it('桌面/手机根容器用 100% 而不是 100vw（防离线 file:// 8px 横向溢出）', () => {
    /* 回归：100vw 含经典滚动条宽度。http 独立态页面有滚动条恰好抵平；
       file:// 单文件无滚动条 → 容器宽 8px，整页横向滚动（2026-12-08 实机 P1）。
       注意：同一选择器也出现在 color-mix 令牌块里，必须匹配「声明 width 的那一处」，
       不能只用 indexOf 取首次出现（会取到令牌块导致假失败）。 */
    const desktopRule = /#app\.app-container:not\(\[data-view="mobile"\]\)\{([^}]*)\}/.exec(css);
    expect(desktopRule, '未找到桌面根容器规则').toBeTruthy();
    expect(desktopRule[1]).toContain('width:100%;');
    expect(desktopRule[1]).not.toContain('width:100vw;');
    const mobileRule = /#app\.app-container\[data-view="mobile"\]\{width:([^;}]*)/.exec(css);
    expect(mobileRule, '未找到手机根容器宽度声明').toBeTruthy();
    expect(mobileRule[1].trim()).toBe('100%');
  });

  it('反馈按钮禁止裁切功能性文案（取消 max-width 上限与省略号）', () => {
    /* 回归：.fguide-btn 的 max-width:9em + text-overflow:ellipsis 会把
       「去设置里提交 Issue」左右字挤掉（390px 截图贴边裁切）。 */
    expect(css).toMatch(/\.lf-channels \.fguide-btn\{[^}]*max-width:none/);
    expect(css).toMatch(/\.lf-channels \.fguide-btn\{[^}]*text-overflow:clip/);
    // 按钮名本身已按 G-16 收短。
    const zh = readFileSync(new URL('../src/i18n/locales/zh-CN.js', import.meta.url), 'utf-8');
    expect(zh).toMatch(/'log\.feedbackIssue':\s*'提交 Issue'/);
  });

  it('扩展安装报告导出只有唯一实现，字段口径固定', () => {
    /* 回归（2026-12-08 红队 P2）：安装页与报告页各写一份导出，
       一边是 {generatedAt,total,ok,failed,results}，另一边只有 {generatedAt,results}，
       同一个「导出报告」按钮在两张面板里导出的内容不一致。 */
    expect((view.match(/function exportExtInstallReport/g) || [])).toHaveLength(1);
    expect((view.match(/function exportExtInstallFailed/g) || [])).toHaveLength(1);
    // 文件名常量也只定义一次（避免两边各写一个字面量再漂移）。
    expect((view.match(/const EXT_INSTALL_REPORT_FILE/g) || [])).toHaveLength(1);
    expect((view.match(/const EXT_INSTALL_FAILED_FILE/g) || [])).toHaveLength(1);
    // 两处面板都委托到同一实现。
    expect((view.match(/exportExtInstallReport\(/g) || []).length).toBeGreaterThanOrEqual(3);
    expect((view.match(/exportExtInstallFailed\(/g) || []).length).toBeGreaterThanOrEqual(3);
    // 口径里必须有 total/ok/failed 三个字段。
    const impl = view.slice(view.indexOf('function exportExtInstallReport'), view.indexOf('function accountRowHtml'));
    for (const field of ['generatedAt', 'total', 'ok', 'failed', 'results']) {
      expect(impl, field).toContain(field);
    }
  });

  it('失败诊断行传「键」而不是已翻译文案（防 missing key 刷屏，实机 P0）', () => {
    /* 回归：`line(key, cls, value)` 内部首件事就是 t(key)。
       调用处若先 tt() 翻成中文再传进来，就会 t('错误码') → 每次重绘一条
       `[i18n] missing key: 错误码`，实测一次渲染刷出 39 条告警。 */
    expect(view).not.toMatch(/line\(tt\(/);
    for (const key of ['taskq.failStage', 'taskq.failCode', 'taskq.failCorrelationId',
      'taskq.failDetail', 'taskq.failReason', 'taskq.failEntry', 'taskq.failHint']) {
      expect(view, key).toContain(`line('${key}'`);
    }
    // line() 必须自己做「有键用 t、缺键才 tt 一次」的判定。
    expect(view).toContain('const label = hasKey(key) ? t(key) : tt(fallbackKey||key, key);');
  });
});

describe('2026-12-09 全域实机 UI 审计修复回归守卫（UI-01 ~ UI-07）', () => {
  it('UI-01：volChartHtml 不再输出重复颜色图例 volLegendHtml / .vc-legend（颜色由下方树行 .tree-dot 解释）', () => {
    expect(view).not.toContain('function volLegendHtml');
    expect(view).not.toContain('vc-legend');
  });

  it('UI-02：树行拆分出 .tree-status 与 .tree-subrow，手机端取消 (✓) 圆形对勾与防 320px 挤折', () => {
    expect(view).toContain('class="tree-subrow"');
    expect(view).toContain('class="tree-status"');
    expect(css).toContain('#app.app-container .tree-subrow{display:contents}');
    expect(css).toMatch(/#app\.app-container\[data-view="mobile"\] \.tree-pill \.pill-sym\{display:none\}/);
    expect(css).toMatch(/#app\.app-container\[data-view="mobile"\] \.tree-pill \.pill-txt\{display:inline\}/);
  });

  it('UI-04：#extmgr-tabs 物理分离到 .ext-subbar，不再挤在顶栏 .panel-actions 内', () => {
    const extHeadStart = tpl.indexOf('id="extension-view"');
    const extSubbarIdx = tpl.indexOf('class="ext-subbar"', extHeadStart);
    const extTabsIdx = tpl.indexOf('id="extmgr-tabs"', extHeadStart);
    const panelActionsEnd = tpl.indexOf('</div>', tpl.indexOf('class="panel-actions"', extHeadStart));
    expect(extSubbarIdx).toBeGreaterThan(panelActionsEnd);
    expect(extTabsIdx).toBeGreaterThan(extSubbarIdx);
    expect(css).toContain('#app.app-container .ext-subbar');
  });

  it('UI-05/06：手机端 .esr-hint 与 .zone-toolbar 允许换行且不右溢', () => {
    expect(css).toMatch(/#app\.app-container \.zone-toolbar\{[^}]*flex-wrap:wrap/);
    expect(css).toMatch(/#app\.app-container\[data-view="mobile"\] \.ext-ref-switch\{[^}]*flex-wrap:wrap/);
    expect(css).toMatch(/#app\.app-container\[data-view="mobile"\] \.ext-ref-switch \.esr-hint\{[^}]*white-space:normal/);
  });

  it('UI-07：存储审查 #si-bar / #si-legend 按 siEntryById 还原类目配色，不因模型裁剪丢失 categoryKey', () => {
    expect(view).toContain('const siEntryById = new Map();');
    expect(view).toContain('categoryColorClass(entry?.categoryKey || entry?.key || seg.id)');
  });
});
