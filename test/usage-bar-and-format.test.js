import { describe, expect, it } from 'vitest';
import { buildUsageBarModel } from '../src/core/chart-model.js';
import {
  BYTES_PER_MB,
  fmtMB,
  formatBytes,
  formatDuration,
  formatRate,
  formatSize,
  formatSizeOrUnknown,
} from '../src/core/format-model.js';

/* 2026-12-08 主人明令：配额条 #quota-head、存储审查 #si-bar、数据包卡 .vol-chart
   三处占用显示必须共用同一套同构模型，禁止各算各的。 */
describe('buildUsageBarModel · 同构占用条模型', () => {
  const item = (bytes, label) => ({ bytes, label: label || `${bytes}B` });

  it('有总配额时按「已用 + 剩余」拆分，百分比之和为 100', () => {
    const model = buildUsageBarModel([item(30 * BYTES_PER_MB, 'a'), item(20 * BYTES_PER_MB, 'b')], {
      totalBytes: 100 * BYTES_PER_MB,
    });
    expect(model.totals.usedBytes).toBe(50 * BYTES_PER_MB);
    expect(model.totals.freeBytes).toBe(50 * BYTES_PER_MB);
    expect(model.totals.usedPct).toBe(50);
    expect(model.totals.unknownTotal).toBe(false);
    expect(model.hasRemainder).toBe(true);
    const sum = model.segments.reduce((acc, s) => acc + s.pct, 0);
    expect(Math.round(sum * 100) / 100).toBe(100);
    const remainder = model.segments.find((s) => s.kind === 'remainder');
    expect(remainder.bytes).toBe(50 * BYTES_PER_MB);
  });

  it('极小项不消失：低于阈值的段被抬到最小可视宽度，但 exactPct 保留真实占比', () => {
    // 999 MiB + 1 KiB：后者真实占比 ≈0.0001%，视觉上会被抬到 minSegmentPct
    const tiny = 1024;
    const big = 999 * BYTES_PER_MB;
    const model = buildUsageBarModel([item(big, 'big'), item(tiny, 'tiny')], {
      totalBytes: 1000 * BYTES_PER_MB,
      minSegmentPct: 1,
    });
    const tinySeg = model.segments.find((s) => s.label === 'tiny');
    expect(tinySeg.pct).toBeGreaterThanOrEqual(1);
    // 读数不因视觉放大而改变（G-34）
    expect(tinySeg.exactPct).toBeLessThan(0.01);
    expect(tinySeg.exactPct).toBeCloseTo((tiny / (1000 * BYTES_PER_MB)) * 100, 6);
    const sum = model.segments.reduce((acc, s) => acc + s.pct, 0);
    expect(sum).toBeCloseTo(100, 1);
  });

  it('未给总量：unknownTotal=true、无剩余段、level=unknown（不假 0）', () => {
    const model = buildUsageBarModel([item(10 * BYTES_PER_MB), item(5 * BYTES_PER_MB)]);
    expect(model.totals.unknownTotal).toBe(true);
    expect(model.totals.totalBytes).toBeNull();
    expect(model.totals.freeBytes).toBeNull();
    expect(model.hasRemainder).toBe(false);
    expect(model.level).toBe('unknown');
    expect(model.segments.some((s) => s.kind === 'remainder')).toBe(false);
  });

  it('告警分级按真实占比：ok / warn / danger', () => {
    const mk = (usedMb) => buildUsageBarModel([item(usedMb * BYTES_PER_MB)], {
      totalBytes: 100 * BYTES_PER_MB, warnPct: 80, dangerPct: 95,
    }).level;
    expect(mk(10)).toBe('ok');
    expect(mk(85)).toBe('warn');
    expect(mk(96)).toBe('danger');
  });

  it('Top-N 归并只影响呈现，totals 仍反映全部输入', () => {
    const items = [
      item(50 * BYTES_PER_MB, 'a'), item(30 * BYTES_PER_MB, 'b'),
      item(10 * BYTES_PER_MB, 'c'), item(5 * BYTES_PER_MB, 'd'),
    ];
    const model = buildUsageBarModel(items, { totalBytes: 100 * BYTES_PER_MB, topN: 2 });
    expect(model.totals.usedBytes).toBe(95 * BYTES_PER_MB);
    const others = model.segments.find((s) => s.kind === 'others');
    expect(others).toBeTruthy();
    expect(others.bytes).toBe(15 * BYTES_PER_MB);
    expect(others.count).toBe(2);
    // 前二项仍在
    expect(model.segments.filter((s) => s.kind === 'item').map((s) => s.label)).toEqual(['a', 'b']);
  });

  it('空输入 / 脏输入不抛，返回空段与零读数', () => {
    for (const bad of [null, undefined, [], 'nope', [{ bytes: -1 }, { bytes: NaN }, null]]) {
      const model = buildUsageBarModel(bad, { totalBytes: 100 });
      expect(model.segments).toEqual([]);
      expect(model.totals.usedBytes).toBe(0);
      expect(Array.isArray(model.segments)).toBe(true);
    }
  });

  it('已用超过总量时不出现负剩余段，usedPct 封顶 100', () => {
    const model = buildUsageBarModel([item(120 * BYTES_PER_MB)], { totalBytes: 100 * BYTES_PER_MB });
    expect(model.totals.freeBytes).toBe(0);
    expect(model.totals.usedPct).toBe(100);
    expect(model.hasRemainder).toBe(false);
    expect(model.level).toBe('danger');
  });

  it('兼容 mb / value 字段（UI 侧历史形态）', () => {
    const model = buildUsageBarModel([{ mb: 10, label: 'x' }, { value: 5 * BYTES_PER_MB, label: 'y' }], {
      totalBytes: 20 * BYTES_PER_MB,
    });
    expect(model.totals.usedBytes).toBe(15 * BYTES_PER_MB);
    expect(model.totals.usedPct).toBe(75);
  });
});

describe('format-model · 格式化唯一真源', () => {
  it('formatBytes：非零字节绝不被显示成 0 B（铁律 5）', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(462)).toBe('462 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(12.3 * BYTES_PER_MB)).toBe('12.3 MB');
    expect(formatBytes(512 * BYTES_PER_MB)).toBe('512 MB');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(NaN)).toBe('0 B');
  });

  it('formatSize 与 formatBytes 同源；formatSizeOrUnknown 区分「未读到」与「0」', () => {
    expect(formatSize(2048)).toBe(formatBytes(2048));
    expect(formatSizeOrUnknown(null)).toBe('?');
    expect(formatSizeOrUnknown(undefined)).toBe('?');
    expect(formatSizeOrUnknown(NaN)).toBe('?');
    expect(formatSizeOrUnknown(0)).toBe('0 B');
    expect(formatSizeOrUnknown(1024)).toBe('1.0 KB');
  });

  it('fmtMB：< 1 KB 用字节单位，不显示 0 KB', () => {
    expect(fmtMB(0)).toBe('0 B');
    expect(fmtMB(462 / BYTES_PER_MB)).toBe('462 B');
    expect(fmtMB(12.34)).toBe('12.3 MB');
    expect(fmtMB(2048)).toBe('2.0 GB');
  });

  it('formatDuration：秒 / 分秒 / 整分', () => {
    expect(formatDuration(0)).toBe('0秒');
    expect(formatDuration(23_400)).toBe('23秒');
    expect(formatDuration(83_000)).toBe('1分23秒');
    expect(formatDuration(120_000)).toBe('2分');
    expect(formatDuration(-1)).toBe('0秒');
  });

  it('formatRate：非正值给破折号，不假 0', () => {
    expect(formatRate(0)).toBe('—');
    expect(formatRate(-1)).toBe('—');
    expect(formatRate(1024)).toBe('1.0 KB/s');
  });
});
