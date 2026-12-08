import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  TEMPLATE_FILE,
  SHELL_HTML,
  DEFAULT_TARGETS,
  HOST_OWNED_IDS,
  DYNAMIC_SUFFIX_FAMILIES,
  extractTemplateIds,
  extractDynamicIds,
  extractDomRefs,
  checkForwardRefs,
  checkReverseRefs,
  collectSources,
  matchesSuffixFamily,
  extractModuleEdges,
  resolveModuleFile,
  checkModuleGraph,
  checkSyntax,
} from '../tooling/check-dom-refs.mjs';

describe('双向 DOM 契约守卫 (check-dom-refs)', () => {
  it('正向校验：拦截 JS 引用了但模板中不存在的幽灵 DOM ID', () => {
    const templateIds = extractTemplateIds('<div id="lan-scan"><p id="real-node"></p></div>');
    const violations = checkForwardRefs({
      sources: {
        'fake-view.js': `
          const a = document.getElementById('real-node');
          const b = document.getElementById('ghost-missing-error');
          const c = document.querySelector('#another-ghost');
        `,
      },
      templateIds,
    });
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.id)).toEqual(['ghost-missing-error', 'another-ghost']);
  });

  it('反向校验：拦截模板中新增但全仓无人消费的死骨架 ID', () => {
    const templateIds = extractTemplateIds('<div id="used-id"></div><div id="dead-skeleton-id"></div>');
    const violations = checkReverseRefs({
      templateIds,
      corpus: {
        'app.js': `document.getElementById('used-id')`,
      },
      ignore: [],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].id).toBe('dead-skeleton-id');
  });

  it('动态构造 ID 与宿主自有 ID 不被误报', () => {
    const dynamicIds = extractDynamicIds(`
      el.innerHTML = '<div id="dyn-modal-box"></div>';
      node.id = 'dyn-assigned-id';
    `);
    expect(dynamicIds.has('dyn-modal-box')).toBe(true);
    expect(dynamicIds.has('dyn-assigned-id')).toBe(true);
    const violations = checkForwardRefs({
      sources: {
        'view.js': `
          document.getElementById('dyn-modal-box');
          document.getElementById('extensions_settings');
        `,
      },
      templateIds: new Set(),
      dynamicIds,
    });
    expect(violations).toHaveLength(0);
  });

  /* 全仓双向扫描要读 144 个模块 + style.css 全文：全量并发跑时实测 2–7s，
     默认 5s 死线在满载下会误报超时。显式放宽到 20s，断言内容不变。 */
  it('实仓全量双向契约校验通过：零幽灵引用、零死骨架', async () => {
    const templateSource = await readFile(TEMPLATE_FILE, 'utf8');
    const shellSource = await readFile(SHELL_HTML, 'utf8');
    const templateIds = new Set([...extractTemplateIds(templateSource), ...extractTemplateIds(shellSource)]);
    const jsFiles = collectSources(['src', 'index.js', 'scripts'], ['.js', '.mjs', '.cjs']);
    const dynamicIds = new Set();
    const sources = {};
    for (const file of jsFiles) {
      const source = await readFile(file, 'utf8');
      for (const id of extractDynamicIds(source)) dynamicIds.add(id);
    }
    for (const file of DEFAULT_TARGETS) {
      if (jsFiles.includes(file)) sources[file] = await readFile(file, 'utf8');
    }
    const forward = checkForwardRefs({ sources, templateIds, dynamicIds });
    expect(forward).toEqual([]);

    /* 反向语料刻意收窄到生产源码：src/ + index.js + style.css（不含 scripts/tooling）。
       验证脚本按 id 抓元素做实测，会掩盖「界面里走不到」的死骨架。 */
    const corpusFiles = collectSources(['src', 'index.js', 'style.css'], ['.js', '.mjs', '.cjs', '.css', '.vue']);
    const corpus = {};
    for (const file of corpusFiles) {
      if (file === TEMPLATE_FILE) continue;
      corpus[file] = await readFile(file, 'utf8');
    }
    const reverse = checkReverseRefs({ templateIds, corpus });
    expect(reverse).toEqual([]);
  }, 20_000);

  it('扩面：扫描表覆盖 6 个此前漏检的 UI 模块', () => {
    for (const file of [
      'src/ui/issue-report.js',
      'src/ui/storage-inspector-browser.js',
      'src/ui/chat-store-inject.js',
      'src/ui/inspect-view.js',
      'src/ui/qr.js',
      'src/ui/vue/mount.js',
    ]) {
      expect(DEFAULT_TARGETS).toContain(file);
    }
  });

  it('扩面：任意接收者的 querySelector 与复合选择器都要提取 #id', () => {
    const refs = extractDomRefs(`
      const a = modalBox.querySelector('#ext-btn-start');
      const b = body.querySelector('#sort-select');
      const c = document.querySelector('#app .app-title h1');
      const d = document.querySelector('.dialogue_popup, .popup, #view-settings, .modal-dialog');
      const e = row.querySelector('#lan-mode-tabs .seg-btn');
      const f = document.querySelectorAll('#ptdm-modules input[data-module]');
    `);
    expect(refs.map((r) => r.id)).toEqual([
      'ext-btn-start',
      'sort-select',
      'app',
      'view-settings',
      'lan-mode-tabs',
      'ptdm-modules',
    ]);
    expect(refs.every((r) => r.kind === 'querySelector')).toBe(true);
  });

  it('扩面：拼接与模板插值选择器仍然整条跳过（不做静态定值猜测）', () => {
    const refs = extractDomRefs(`
      const a = foot.querySelector('#' + BTN_ID);
      const b = document.getElementById('view-' + p);
      const c = box.querySelector(\`#\${dynamicId}\`);
      const d = document.querySelector('#real-static-id');
    `);
    expect(refs.map((r) => r.id)).toEqual(['real-static-id']);
  });

  it('扩面：时态伪类与属性选择器不产生幽灵误报（只看 #id 片段）', () => {
    const refs = extractDomRefs(`
      const a = document.querySelector('#chart-card:not([hidden])');
      const b = document.querySelector('#extension-body [data-extsel]:checked');
      const c = document.querySelector('#log-tabs [data-logtab="log"]');
    `);
    expect(refs.map((r) => r.id)).toEqual(['chart-card', 'extension-body', 'log-tabs']);
    const violations = checkForwardRefs({
      sources: {
        'view.js': `document.querySelector('#chart-card:not([hidden])');`,
      },
      templateIds: extractTemplateIds('<div id="chart-card"></div>'),
      dynamicIds: new Set(),
    });
    expect(violations).toEqual([]);
  });

  it('宿主白名单补齐 tt-btn / pt-btn / ptdm-modules，且每条都写明宿主归属', () => {
    for (const id of ['st-pack-transfer-tt-btn', 'st-pack-transfer-pt-btn', 'ptdm-modules']) {
      expect(HOST_OWNED_IDS).toHaveProperty(id);
      expect(HOST_OWNED_IDS[id].length).toBeGreaterThan(4);
    }
    const violations = checkForwardRefs({
      sources: {
        'host-bridge.js': `
          document.getElementById('st-pack-transfer-tt-btn');
          document.getElementById('st-pack-transfer-pt-btn');
          document.querySelectorAll('#ptdm-modules input[data-module]');
        `,
      },
      templateIds: new Set(),
      dynamicIds: new Set(),
    });
    expect(violations).toEqual([]);
  });

  it('动态后缀家族：base-N 可解析，base-<非数字> 仍被拦截', () => {
    const base = DYNAMIC_SUFFIX_FAMILIES[0].base;
    expect(matchesSuffixFamily(base)).toBe(true);
    expect(matchesSuffixFamily(`${base}-1`)).toBe(true);
    expect(matchesSuffixFamily(`${base}-12`)).toBe(true);
    expect(matchesSuffixFamily(`${base}-abc`)).toBe(false);
    expect(matchesSuffixFamily(`${base}-1x`)).toBe(false);
    expect(matchesSuffixFamily('unrelated-btn-1')).toBe(false);

    const violations = checkForwardRefs({
      sources: {
        'host-bridge.js': `
          document.getElementById('${base}-1');
          document.getElementById('${base}-2');
          document.getElementById('${base}-abc');
        `,
      },
      templateIds: new Set(),
      dynamicIds: new Set(),
    });
    expect(violations.map((v) => v.id)).toEqual([`${base}-abc`]);
  });

  it('反向收窄：只被 scripts/ 消费的 id 必须报死骨架（不得被验证脚本掩盖）', () => {
    const templateIds = extractTemplateIds('<div id="only-test-script-touches-it"></div>');
    const productionCorpus = { 'app.js': 'const x = 1;' };
    expect(checkReverseRefs({ templateIds, corpus: productionCorpus, ignore: [] })).toHaveLength(1);
    const withScriptCorpus = {
      ...productionCorpus,
      'scripts/ui-verify.cjs': `page.locator('#only-test-script-touches-it')`,
    };
    expect(checkReverseRefs({ templateIds, corpus: withScriptCorpus, ignore: [] })).toHaveLength(0);
  });

  it('反向白色名单：view-help 由 getElementById("view-" + p) 动态消费，须有登记说明', async () => {
    const { REVERSE_ALLOWLIST } = await import('../tooling/check-dom-refs.mjs');
    expect(REVERSE_ALLOWLIST).toHaveProperty('view-help');
    expect(REVERSE_ALLOWLIST['view-help']).toContain('view-');
    const templateIds = extractTemplateIds('<section id="view-help"></section>');
    expect(checkReverseRefs({ templateIds, corpus: {}, ignore: Object.keys(REVERSE_ALLOWLIST) })).toEqual([]);
  });

  it('extractDomRefs 仅提取静态字面量调用，跳过动态拼接', () => {
    const refs = extractDomRefs(`
      document.getElementById('static-one');
      document.getElementById('prefix-' + id);
      document.getElementById(\`tpl-\${x}\`);
    `);
    expect(refs.map((r) => r.id)).toEqual(['static-one']);
  });
});

/**
 * 模块图完整性护栏（2026-12-08 · matrix-testing-protocol.md 闸门零第 2 条）。
 *
 * 本组必须能拦住的真实事故：`export { formatBytes } from './format-model.js'`
 * 在 ESM 里**不创建局部绑定**，同文件继续裸用 `formatBytes(x)` 时，
 * 语法检查、局部单测、打包全都不报错，只有浏览器执行到那一行才 ReferenceError。
 */
describe('模块图完整性护栏 (check-dom-refs · module graph)', () => {
  /* 解析用真实仓库根：路径补全（.js / index.js）必须对着真实文件系统才有效。
     早期版本传 '/' 导致所有相对路径都被判 unresolved，测试自身失真。 */
  const REPO_ROOT = process.cwd();
  it('extractModuleEdges 正确区分静态导入与重导出，且跳过注释与动态 import', () => {
    const source = `
      // import { fake } from './fake.js';
      /* export { alsoFake } from './fake.js'; */
      import { a, b as c } from './one.js';
      import def from './two.js';
      import * as ns from './three.js';
      import './side-effect.js';
      export { d, e as f } from './four.js';
      export * from './five.js';
      const lazy = import('./lazy.js');
    `;
    const edges = extractModuleEdges(source);
    const specs = edges.map((e) => e.specifier);
    expect(specs).toEqual(['./one.js', './two.js', './three.js', './side-effect.js', './four.js', './five.js']);
    expect(specs).not.toContain('./fake.js');
    expect(specs).not.toContain('./lazy.js');
    const reExport = edges.find((e) => e.specifier === './four.js');
    expect(reExport.isReExport).toBe(true);
    expect(reExport.named).toEqual([{ imported: 'd', local: 'd' }, { imported: 'e', local: 'f' }]);
  });

  it('拦截「重导出后同文件裸用」（真实 ReferenceError 定时炸弹）', () => {
    const violations = checkModuleGraph(new Map([
      ['src/a.js', `
        export { size } from './b.js';
        export function show(x) { return size(x); }
      `],
      ['src/b.js', `export function size() { return 1; }`],
    ]), { rootDir: REPO_ROOT });
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe('re-export-unbound');
    expect(violations[0].message).toContain('size');
  });

  it('已补 import 的多入口重导出不再误报', () => {
    const violations = checkModuleGraph(new Map([
      ['src/a.js', `
        import { size } from './b.js';
        export { size } from './b.js';
        export function show(x) { return size(x); }
      `],
      ['src/b.js', `export function size() { return 1; }`],
    ]), { rootDir: REPO_ROOT });
    expect(violations).toEqual([]);
  });

  it('拦截不存在的命名导出与无法解析的相对路径', () => {
    const violations = checkModuleGraph(new Map([
      ['src/a.js', `
        import { missingThing } from './b.js';
        import { ghost } from './does-not-exist.js';
      `],
      ['src/b.js', `export function present() { return 1; }`],
    ]), { rootDir: REPO_ROOT });
    const kinds = violations.map((v) => v.kind).sort();
    expect(kinds).toContain('missing-export');
    expect(kinds).toContain('unresolved');
    expect(violations.find((v) => v.kind === 'missing-export').message).toContain('missingThing');
  });

  it('resolveModuleFile 支持 .js / index.js 补全，裸包名一律返回 null', () => {
    const root = process.cwd();
    expect(resolveModuleFile('src/ui/export-queue.js', '../core/format-model.js', root)).toBe('src/core/format-model.js');
    expect(resolveModuleFile('index.js', './src/ui/export-queue.js', root)).toBe('src/ui/export-queue.js');
    expect(resolveModuleFile('src/ui/a.js', 'vue', root)).toBeNull();
    expect(resolveModuleFile('src/ui/a.js', './no-such-module.js', root)).toBe('');
  });

  it('剥离 import/export 花括号内的行注释与块注释，不误报 missing-export', () => {
    const violations = checkModuleGraph(new Map([
      ['src/a.js', `
        import /* outer */ {
          alpha,
          /* 多行注释含逗号, 花括号 { } 与别名 */
          beta, // 行注释含逗号,
          gamma as g,
        } from './b.js';
      `],
      ['src/b.js', `export const alpha = 1; export const beta = 2; export const gamma = 3;`],
    ]), { rootDir: REPO_ROOT });
    expect(violations).toEqual([]);
  });
});

/**
 * 全仓 JS 语法闸门（2026-12-08 主人明令）。
 *
 * 真实事故：模板字符串内的 HTML 注释写了两个反引号，提前闭合外层模板串，
 * 浏览器直接 `Uncaught SyntaxError`。文本正则会认为文件「完全正常」——
 * 只有真正的解析器能看见字符串边界，所以这层闸门必须存在。
 */
describe('全仓 JS 语法闸门 (check-dom-refs · syntax)', () => {
  it('拦截模板字符串内未转义反引号闭合（真实白屏事故）', async () => {
    const broken = [
      '// 只做语法校验，不会被真的执行',
      'export function getHtml() {',
      '  return `',
      '    <!-- old: `#log-export` (未转义反引号提前闭合) -->',
      '    <div id="app"></div>',
      '  `;',
      '}',
    ].join('\n');
    const failures = await checkSyntax(new Map([['src/ui/broken-template.js', broken]]));
    expect(failures).toHaveLength(1);
    expect(failures[0].file).toBe('src/ui/broken-template.js');
    expect(failures[0].message).toContain('broken-template.js');
  });

  it('合法模块不被误报（含可选链、类字段、顶层 await）', async () => {
    const ok = [
      'const data = { a: 1 };',
      'export const picked = data?.a ?? 0;',
      'export class Box { #secret = 1; get value() { return this.#secret; } }',
      'export const later = Promise.resolve(1);',
    ].join('\n');
    expect(await checkSyntax(new Map([['src/ok.js', ok]]))).toEqual([]);
  });

  /* 全仓 144 个模块交给 ESM 解析器编译：全量并发跑测试时实测约 2–5s，
     默认 5s 死线在满载下会误报超时（本次复现）。显式放宽到 20s，
     断言内容不变——超时只是在给「编译 144 个模块」这件真实的耗时任务留余量。 */
  it('实仓 src/** 与 index.js 全部通过语法解析', async () => {
    const sources = new Map();
    for (const file of collectSources(['src', 'index.js'], ['.js'])) {
      sources.set(file, await readFile(file, 'utf8'));
    }
    expect(sources.size).toBeGreaterThan(100);
    expect(await checkSyntax(sources)).toEqual([]);
  }, 20_000);
});
