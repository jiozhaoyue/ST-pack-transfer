import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { triggerBlobDownload } from '../src/ui/export-queue.js';
import zh from '../src/i18n/locales/zh-CN.js';
import en from '../src/i18n/locales/en-US.js';

const indexJs = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');
const viewJs = readFileSync(new URL('../src/ui/workbench-view.js', import.meta.url), 'utf-8');
const pluginDataJs = readFileSync(new URL('../src/ui/plugin-data.js', import.meta.url), 'utf-8');
const exportQueueJs = readFileSync(new URL('../src/ui/export-queue.js', import.meta.url), 'utf-8');
const css = readFileSync(new URL('../style.css', import.meta.url), 'utf-8');

describe('导出区下载链路与全仓 <a> 下载挂载防回归', () => {
  it('triggerBlobDownload 拒绝空/缺失 Blob，避免假成功 100%', () => {
    expect(triggerBlobDownload(null, 'a.zip')).toEqual({ ok: false, reason: 'missing-blob', size: 0 });
    expect(triggerBlobDownload(new Blob([]), 'empty.zip')).toEqual({ ok: false, reason: 'empty-blob', size: 0 });
    expect(triggerBlobDownload(new Blob([]), 'empty.txt', { allowEmpty: true }).ok).toBe(true);
  });

  it('triggerBlobDownload 在有 DOM 时将 <a> 挂载到 document.body 再触发 click，并为无 MIME 的 OPFS Blob 补全类型', () => {
    const origDoc = globalThis.document;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let appended = false;
    let clickedWhileAttached = false;
    let passedBlob = null;
    let createdAnchor = null;

    URL.createObjectURL = (b) => {
      passedBlob = b;
      return 'blob:mock-download';
    };
    URL.revokeObjectURL = () => {};
    globalThis.document = {
      body: {
        appendChild(el) {
          appended = true;
          el.parentNode = this;
        },
        removeChild(el) {
          el.parentNode = null;
        },
      },
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          href: '',
          download: '',
          rel: '',
          style: {},
          parentNode: null,
          click() {
            clickedWhileAttached = Boolean(this.parentNode);
          },
          remove() {
            this.parentNode = null;
          },
        };
        createdAnchor = el;
        return el;
      },
    };
    try {
      const raw = new Blob(['PK\x03\x04test']); // 空 MIME 模拟 OPFS File
      const res = triggerBlobDownload(raw, 'TauriTavern_part1.zip');
      expect(res.ok).toBe(true);
      expect(appended).toBe(true);
      expect(clickedWhileAttached).toBe(true);
      expect(createdAnchor.download).toBe('TauriTavern_part1.zip');
      expect(createdAnchor.rel).toBe('noopener');
      expect(createdAnchor.style.display).toBe('none');
      expect(passedBlob.type).toBe('application/zip');
    } finally {
      globalThis.document = origDoc;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('全仓所有 a.download 触发点均挂载至 document.body（零游离 a.click）', () => {
    expect(indexJs).toContain('triggerBlobDownload');
    expect(indexJs).not.toMatch(/a\.download\s*=\s*name;\s*a\.click\(\)/);
    expect(viewJs).not.toMatch(/a\.download=name;\s*a\.click\(\)/);
    expect(pluginDataJs).toContain('document.body.appendChild(a)');
    expect(exportQueueJs).toContain('document.body.appendChild(a)');
  });

  it('downloadSelected 缺失 Blob 时显式报错而非静默 100% 完成，成功时给出 toast 反馈', () => {
    const start = indexJs.indexOf('async function downloadSelected');
    const end = indexJs.indexOf('async function copyBack');
    const fn = indexJs.slice(start, end);
    expect(fn).toContain('toast.downloadMissingBlob');
    expect(fn).toContain('toast.downloadStarted');
    expect(fn).toContain('if (count === 0)');
  });
});

describe('任务队列展开态防宿主 .is-open 劫持与样式可读性契约', () => {
  it('.lq-row 与 .lq-row.is-open 强制纵向 flex 列布局，防止宿主 .is-open{display:flex} 把展开行挤成竖排折字', () => {
    expect(css).toMatch(/#app\.app-container \.lq-row,\s*#app\.app-container \.lq-row\.is-open\{[^}]*display:flex;flex-direction:column/);
    expect(css).toMatch(/#app\.app-container \.lq-bar\{[^}]*width:100%/);
    expect(css).toMatch(/#app\.app-container \.lq-detail\{[^}]*width:100%/);
  });

  it('.lq-status 采用高对比度胶囊样式，浅/深主题均可读', () => {
    expect(css).toMatch(/#app\.app-container \.lq-row\.is-done \.lq-status\{[^}]*color:var\(--text\)/);
  });

  it('.lq-detail-acts .tree-mini 锁定紧凑按钮几何，避免被宿主 button 样式拉成细长条', () => {
    expect(css).toMatch(/#app\.app-container \.lq-detail-acts \.tree-mini\{[^}]*display:inline-flex/);
  });
});

describe('异常大弹窗契约（非硬编码 i18n + 动态渠道）', () => {
  const keys = [
    'errorModal.title',
    'errorModal.policyTitle',
    'errorModal.policyBody',
    'errorModal.envHeading',
    'errorModal.copyAll',
    'errorModal.copied',
    'errorModal.downloadLog',
    'errorModal.viewLog',
    'errorModal.close',
    'errorModal.channelsLead',
    'toast.downloadMissingBlob',
    'toast.downloadPartialMissing',
  ];

  it('zh-CN 与 en-US 均完整定义异常大弹窗与下载错误文案键', () => {
    for (const k of keys) {
      expect(zh[k], `zh missing ${k}`).toBeTruthy();
      expect(en[k], `en missing ${k}`).toBeTruthy();
    }
    expect(zh['errorModal.policyBody']).toContain('日志');
    expect(zh['errorModal.policyBody']).toContain('拒绝');
  });

  it('异常大弹窗复用 #confirm-dialog.is-error-modal 且零硬编码外链主机名', () => {
    expect(viewJs).toContain('function showErrorModal');
    expect(viewJs).toContain('is-error-modal');
    expect(viewJs).toContain('errorModal.policyBody');
    expect(viewJs).not.toMatch(/discord\.com/);
    expect(css).toContain('#app.app-container .confirm-dialog.is-error-modal');
  });
});
