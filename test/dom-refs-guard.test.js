import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  TEMPLATE_FILE,
  SHELL_HTML,
  DEFAULT_TARGETS,
  extractTemplateIds,
  extractDynamicIds,
  extractDomRefs,
  checkForwardRefs,
  checkReverseRefs,
  collectSources,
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

    const corpusFiles = collectSources(
      ['src', 'index.js', 'style.css', 'index.html', 'scripts', 'tooling'],
      ['.js', '.mjs', '.cjs', '.css', '.html', '.vue', '.json'],
    );
    const corpus = {};
    for (const file of corpusFiles) {
      if (file === TEMPLATE_FILE) continue;
      corpus[file] = await readFile(file, 'utf8');
    }
    const reverse = checkReverseRefs({ templateIds, corpus });
    expect(reverse).toEqual([]);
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
