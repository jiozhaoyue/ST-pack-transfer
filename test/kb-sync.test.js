/**
 * KB 单一真源守卫（PLAN §1.1 / v1.0.0）。
 *
 * 这些断言存在的理由：`src/shared/kb/*.json` 一旦与代码常量、生成产物或
 * 消费方脱节，就会退化成「第二套手写事实」——这正是审计里所有漂移的根因
 * （恢复模式文案与 docs 打架、宿主能力 8 张表、`函数 fmtMB` 双份）。
 * 因此这里不只测「文件能解析」，而是逐条比对**代码真值**。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildArtifacts } from '../tooling/kb-codegen.mjs';
import zhCN from '../src/i18n/locales/zh-CN.js';
import enUS from '../src/i18n/locales/en-US.js';
import {
  KB_FEATURES, KB_TOPICS, KB_HOSTS, KB_LIMITS, KB_ERROR_CODES, kbFeaturesOf, kbKeysOf,
} from '../src/shared/kb/generated.js';
import { HOST_MATRIX } from '../src/core/host-capabilities.js';
import { DIAG_CODES } from '../src/core/task-diagnostics.js';
import { SPLIT_MIN, SPLIT_MAX } from '../src/core/chart-model.js';
import { INLINE_BYTES_MAX } from '../src/app/transfer-runner.js';
import { DIGEST_MAX_BYTES } from '../src/core/lan-transfer.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const KB = (name) => JSON.parse(readFileSync(resolve(ROOT, 'src/shared/kb', name), 'utf8'));
const TEMPLATE = readFileSync(resolve(ROOT, 'src/ui/workbench-template.js'), 'utf8');
const VIEW = readFileSync(resolve(ROOT, 'src/ui/workbench-view.js'), 'utf8');

describe('KB 真源：结构与双语', () => {
  const features = KB('features.json');
  const hosts = KB('hosts.json');
  const errors = KB('errors.json');
  const limits = KB('limits.json');

  it('四份真源都带版本号与至少一条内容', () => {
    expect(features.version).toBeGreaterThan(0);
    expect(hosts.version).toBeGreaterThan(0);
    expect(errors.version).toBeGreaterThan(0);
    expect(limits.version).toBeGreaterThan(0);
    expect(features.features.length).toBeGreaterThan(0);
    expect(hosts.hosts.length).toBe(5);
  });

  it('feature id 全仓唯一，且每条都有 zh/en 标题与正文', () => {
    const ids = features.features.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of features.features) {
      expect(f.title.zh.trim(), f.id).not.toBe('');
      expect(f.title.en.trim(), f.id).not.toBe('');
      expect(f.summary.zh.trim(), f.id).not.toBe('');
      expect(f.summary.en.trim(), f.id).not.toBe('');
    }
  });

  it('point id 在所属 feature 内唯一，且 zh/en 均非空', () => {
    for (const f of features.features) {
      const ids = f.points.map((p) => p.id);
      expect(new Set(ids).size, f.id).toBe(ids.length);
      for (const p of f.points) {
        expect(p.zh.trim(), `${f.id}.${p.id}`).not.toBe('');
        expect(p.en.trim(), `${f.id}.${p.id}`).not.toBe('');
      }
    }
  });

  it('visibility 只允许 public / ui-only', () => {
    for (const f of features.features) {
      expect(['public', 'ui-only'], f.id).toContain(f.visibility);
    }
  });
});

describe('KB 宿主矩阵与代码逐字段一致', () => {
  it('宿主集合与 HOST_MATRIX 完全相同（不多不少）', () => {
    expect(Object.keys(KB_HOSTS).sort()).toEqual(Object.keys(HOST_MATRIX).sort());
  });

  it('每个宿主的每个能力字段都等于 HOST_MATRIX', () => {
    for (const [id, kbHost] of Object.entries(KB_HOSTS)) {
      const code = HOST_MATRIX[id];
      expect(kbHost.bulkRestore, id).toBe(code.bulkRestore);
      expect(kbHost.itemRestore, id).toBe(code.itemRestore);
      expect(kbHost.granularity, id).toBe(code.granularity);
      expect(kbHost.backupSelection, id).toBe(code.backupSelection);
      expect(kbHost.accountWindow, id).toBe(code.accountWindow);
      expect(kbHost.storagePage, id).toBe(code.storagePage);
      expect(kbHost.serverTransfer, id).toBe(code.serverTransfer);
      expect(kbHost.nativeExportTrigger, id).toBe(code.nativeExportTrigger);
      expect(kbHost.nativeBusyProbe, id).toBe(code.nativeBusyProbe);
      expect(kbHost.userFiles, id).toEqual([...code.userFiles]);
      expect(kbHost.storageEngines, id).toEqual([...code.storageEngines]);
      expect(kbHost.excludedCategories, id).toEqual([...code.excluded]);
    }
  });

  it('ST 的分项回灌事实被如实声明（不是二元支持/不支持）', () => {
    expect(KB_HOSTS.st.bulkRestore).toBe(false);
    expect(KB_HOSTS.st.itemRestore).toBe(true);
    expect(KB_HOSTS.st.granularity).toBe('category');
  });

  it('只有 Luker 能整包恢复', () => {
    const bulk = Object.entries(KB_HOSTS).filter(([, h]) => h.bulkRestore).map(([id]) => id);
    expect(bulk.sort()).toEqual(['luker', 'pl']);
  });
});

describe('KB 阈值与代码常量一致', () => {
  it('分卷范围与 chart-model 的 SPLIT_MIN/SPLIT_MAX 相等', () => {
    expect(KB_LIMITS.splitMinMb).toBe(SPLIT_MIN);
    expect(KB_LIMITS.splitMaxMb).toBe(SPLIT_MAX);
  });

  it('内联与校验上限按 MiB 折算后相等', () => {
    expect(KB_LIMITS.inlineBytesMaxMiB).toBe(INLINE_BYTES_MAX / (1024 * 1024));
    expect(KB_LIMITS.lanDigestMaxMiB).toBe(DIGEST_MAX_BYTES / (1024 * 1024));
  });

  it('分卷下限必须小于上限（否则 UI 的夹取会退化成常量）', () => {
    expect(KB_LIMITS.splitMinMb).toBeLessThan(KB_LIMITS.splitMaxMb);
  });

  it('演示读数与 DEMO_PACKAGE_SPECS 的导入区包数/区间一致', () => {
    const start = VIEW.indexOf('const DEMO_PACKAGE_SPECS = Object.freeze([');
    expect(start, 'DEMO_PACKAGE_SPECS 必须存在').toBeGreaterThan(-1);
    const body = VIEW.slice(start, VIEW.indexOf(']);', start));
    const rows = [...body.matchAll(/\[\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'[^']*'\s*,\s*([\d.]+)\s*,\s*[\d.]+\s*,\s*'[^']*'\s*,\s*'(import|export)'/g)]
      .map((m) => ({ mb: Number(m[1]), zone: m[2] }));
    const imported = rows.filter((r) => r.zone === 'import');
    expect(imported.length).toBe(KB_LIMITS.demoCount);
    expect(Math.min(...imported.map((r) => r.mb))).toBe(KB_LIMITS.demoMinSize);
    expect(Math.max(...imported.map((r) => r.mb))).toBe(KB_LIMITS.demoMaxSize);
  });
});

describe('KB 错误码与 DIAG_CODES 一致', () => {
  it('码集合完全相等（不多不少）', () => {
    expect([...KB_ERROR_CODES].sort()).toEqual(Object.keys(DIAG_CODES).sort());
  });

  it('每个码都有 zh/en 的 reason 与 hint', () => {
    const errors = KB('errors.json').errors;
    for (const code of KB_ERROR_CODES) {
      for (const lang of ['zh', 'en']) {
        expect(errors[code].reason[lang].trim(), `${code}.reason.${lang}`).not.toBe('');
        expect(errors[code].hint[lang].trim(), `${code}.hint.${lang}`).not.toBe('');
      }
    }
  });
});

describe('KB 生成产物与 locale 同步', () => {
  it('locale 的 kb.* 键在 zh/en 两侧完全对称', () => {
    const zh = Object.keys(zhCN).filter((k) => k.startsWith('kb.')).sort();
    const en = Object.keys(enUS).filter((k) => k.startsWith('kb.')).sort();
    expect(en).toEqual(zh);
    expect(zh.length).toBeGreaterThan(0);
  });

  it('生成的产物与真源字节一致（手改 locale 区块会被抓住）', () => {
    const { artifacts } = buildArtifacts();
    for (const artifact of artifacts) {
      const current = readFileSync(artifact.file, 'utf8');
      expect(current, `${artifact.file} 与真源不一致，请运行 node tooling/kb-codegen.mjs`)
        .toBe(artifact.content);
    }
  });

  it('locale 里不允许出现字面量 undefined（占位符未填的漏网）', () => {
    for (const [key, value] of Object.entries(zhCN)) {
      if (!key.startsWith('kb.')) continue;
      expect(value, key).not.toContain('undefined');
    }
    for (const [key, value] of Object.entries(enUS)) {
      if (!key.startsWith('kb.')) continue;
      expect(value, key).not.toContain('undefined');
    }
  });

  it('阈值占位符被真实常量填充（不是 {split} 原样留着）', () => {
    expect(zhCN['kb.limit.split']).toBe(`${SPLIT_MIN}–${SPLIT_MAX} MB`);
    expect(zhCN['kb.chart.thresholds.point.split']).toContain(String(SPLIT_MIN));
    expect(zhCN['kb.chart.thresholds.point.split']).not.toContain('{split}');
  });

  it('kbKeysOf 生成的 key 都能在 locale 取到', () => {
    for (const feature of KB_FEATURES) {
      const keys = kbKeysOf(feature.id);
      expect(zhCN[keys.title], keys.title).toBeTruthy();
      expect(enUS[keys.title], keys.title).toBeTruthy();
      expect(zhCN[keys.summary], keys.summary).toBeTruthy();
      for (const pointId of feature.points) {
        const key = keys.point(pointId);
        expect(zhCN[key], key).toBeTruthy();
        expect(enUS[key], key).toBeTruthy();
      }
    }
  });
});

describe('KB 帮助可达性（消灭死主题）', () => {
  const topics = new Set(KB_FEATURES.map((f) => f.topic));

  it('每个 topic 都能在模板或视图里找到 data-help 入口', () => {
    const entries = new Set();
    for (const source of [TEMPLATE, VIEW]) {
      for (const m of source.matchAll(/data-help="([a-zA-Z0-9_-]+)"/g)) entries.add(m[1]);
    }
    for (const topic of topics) {
      expect(entries.has(topic), `帮助主题 ${topic} 没有入口`).toBe(true);
    }
  });

  it('每个 data-help 入口都指向真实存在的 topic（没有孤儿入口）', () => {
    const entries = new Set();
    for (const source of [TEMPLATE, VIEW]) {
      for (const m of source.matchAll(/data-help="([a-zA-Z0-9_-]+)"/g)) entries.add(m[1]);
    }
    for (const entry of entries) {
      expect(topics.has(entry), `data-help="${entry}" 没有对应 KB 主题`).toBe(true);
    }
  });

  it('kbFeaturesOf 按 topic 聚合，未知 topic 返回空数组而不抛错', () => {
    for (const topic of Object.keys(KB_TOPICS)) {
      expect(kbFeaturesOf(topic).length).toBeGreaterThan(0);
    }
    expect(kbFeaturesOf('no-such-topic')).toEqual([]);
  });
});

describe('KB 公开区隔离', () => {
  it('public 条目必须有 docSlug', () => {
    for (const f of KB_FEATURES) {
      if (f.visibility !== 'public') continue;
      expect(f.docSlug, f.id).toBeTruthy();
    }
  });

  it('public 条目不含内部工程编号（G-xx / D-xx / 铁律N 不进公开站）', () => {
    const internal = /\b(?:G|D|R)-\d{1,3}\b|铁律\s*\d+/;
    const features = KB('features.json').features;
    for (const f of features) {
      if (f.visibility !== 'public') continue;
      expect(internal.test(f.summary.zh), f.id).toBe(false);
      expect(internal.test(f.summary.en), f.id).toBe(false);
      for (const p of f.points) {
        expect(internal.test(p.zh), `${f.id}.${p.id}`).toBe(false);
        expect(internal.test(p.en), `${f.id}.${p.id}`).toBe(false);
      }
    }
  });
});

describe('KB 覆盖的帮助主题不再有手抄副本', () => {
  it('WORKBENCH_VIEW 里不再有旧的 HELP 手抄表', () => {
    // 旧实现：`const HELP={ chart:{ title:'help.chart.title', ... } }`
    expect(VIEW).not.toContain('const HELP={');
  });

  it('帮助面板由 KB 派生（kbFeaturesOf / kbKeysOf 确实被引用）', () => {
    expect(VIEW).toContain('kbFeaturesOf');
    expect(VIEW).toContain('kbKeysOf');
  });
});
