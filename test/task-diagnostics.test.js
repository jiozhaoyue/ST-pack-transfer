import { describe, it, expect } from 'vitest';
import {
  DIAG_CODES,
  ERROR_CODES,
  TASK_STAGES,
  classifyTaskError,
  inspectSplitCompleteness,
  formatQueueErrorText,
  isAbortError,
} from '../src/core/task-diagnostics.js';

/** 分卷包构造器：贴近 index.js 落库的 metadata 形状。 */
const part = (index, total, splitId, name) => ({
  name: name || `SillyTavern_default-user_part${index}_2026-12-02_053012.zip`,
  metadata: {
    isSplitPart: true,
    splitId: splitId || 'split-1',
    ...(index != null ? { partIndex: index } : {}),
    ...(total != null ? { partTotal: total } : {}),
  },
});

describe('task-diagnostics · 导出契约', () => {
  it('冻结常量齐备，ERROR_CODES 是 DIAG_CODES 的别名', () => {
    expect(Object.isFrozen(DIAG_CODES)).toBe(true);
    expect(Object.isFrozen(TASK_STAGES)).toBe(true);
    expect(ERROR_CODES).toBe(DIAG_CODES);
    expect(Object.values(DIAG_CODES)).toEqual(expect.arrayContaining([
      'SPLIT_MISSING_PART',
      'CORRUPT_ARCHIVE',
      'STORAGE_QUOTA',
      'WORKER_CRASH',
      'TARGET_INVALID',
      'IO_READ_FAILED',
      'UNKNOWN',
    ]));
  });

  it('诊断对象始终带齐全部字段（含三联引导与关联 id）', () => {
    const diag = classifyTaskError(new Error('boom'), TASK_STAGES.CONVERT);
    expect(Object.keys(diag).sort()).toEqual([
      'code', 'correlationId', 'detail', 'docSlug', 'entryName',
      'helpTopic', 'hint', 'reason', 'stage', 'suggestLog',
    ]);
    expect(typeof diag.reason).toBe('string');
    expect(typeof diag.hint).toBe('string');
    expect(typeof diag.detail).toBe('string');
    expect(typeof diag.entryName).toBe('string');
    expect(typeof diag.correlationId).toBe('string');
    expect(typeof diag.helpTopic).toBe('string');
    expect(typeof diag.docSlug).toBe('string');
    expect(typeof diag.suggestLog).toBe('boolean');
  });
});

describe('classifyTaskError · 错误分类', () => {
  it('SPLIT_MISSING_PART：缺卷清单来自预检结果，而不是猜', () => {
    const diag = classifyTaskError(new Error('whatever'), TASK_STAGES.PREFLIGHT, {
      splitInspection: { complete: false, missingParts: [2, 3], hint: '补齐 part2、part3 后重新导入' },
    });
    expect(diag.code).toBe(DIAG_CODES.SPLIT_MISSING_PART);
    expect(diag.reason).toContain('part2');
    expect(diag.reason).toContain('part3');
    expect(diag.hint).toContain('重新导入');
    // 卷号已在 reason 里，hint 不得再重复一遍卷号。
    expect(diag.hint).not.toContain('part2');
  });

  it('SPLIT_MISSING_PART：异常文本里的缺卷措辞也能识别', () => {
    expect(classifyTaskError(new Error('源包缺少分卷 part2')).code).toBe(DIAG_CODES.SPLIT_MISSING_PART);
    expect(classifyTaskError(new Error('missing split part 3')).code).toBe(DIAG_CODES.SPLIT_MISSING_PART);
  });

  it('CORRUPT_ARCHIVE：ZIP / zstd / CRC / 截断都归损坏', () => {
    const cases = [
      new Error('CRC32 mismatch on entry data.json'),
      new Error('invalid signature: not a zip'),
      new Error('zstd decompression failed: invalid header'),
      new Error('unexpected end of central directory'),
      new Error('解压失败：数据损坏'),
    ];
    for (const err of cases) {
      expect(classifyTaskError(err, TASK_STAGES.READ).code).toBe(DIAG_CODES.CORRUPT_ARCHIVE);
    }
  });

  it('CORRUPT_ARCHIVE：Worker 解压失败优先归损坏而不是进程崩溃', () => {
    const err = new Error('[worker-client] inflate failed on characters/a.png');
    expect(classifyTaskError(err, TASK_STAGES.WORKER).code).toBe(DIAG_CODES.CORRUPT_ARCHIVE);
  });

  it('STORAGE_QUOTA：IDB / OPFS / 内存不足都归配额', () => {
    const cases = [
      Object.assign(new Error('The transaction was aborted'), { name: 'QuotaExceededError' }),
      new Error('NS_ERROR_DOM_QUOTA_REACHED'),
      new Error('No space left on device'),
      new Error('Array buffer allocation failed'),
      new Error('存储空间不足'),
    ];
    for (const err of cases) {
      expect(classifyTaskError(err, TASK_STAGES.STORE).code).toBe(DIAG_CODES.STORAGE_QUOTA);
    }
  });

  it('WORKER_CRASH：加载失败 / 崩溃 / 克隆失败归 Worker', () => {
    const cases = [
      new Error('[worker-client] Worker 加载失败（脚本 404 / CSP 拦截 / 模块解析错误）'),
      new Error('worker crashed unexpectedly'),
      new Error('DataCloneError: could not be cloned'),
    ];
    for (const err of cases) {
      expect(classifyTaskError(err, TASK_STAGES.CONVERT).code).toBe(DIAG_CODES.WORKER_CRASH);
    }
  });

  it('TARGET_INVALID：目标平台 / 分卷阈值 / PT 版本异常归目标', () => {
    const cases = [
      new Error('convert: target 必须是 st|l|tt|pt 之一'),
      new TypeError('splitArchiveEntries: thresholdMB 必须是正数，收到 NaN'),
      new Error('不支持的 PT 归档版本: 2（本工具支持 1）'),
      new Error('unsupported target: xyz'),
    ];
    for (const err of cases) {
      expect(classifyTaskError(err, TASK_STAGES.PREFLIGHT).code).toBe(DIAG_CODES.TARGET_INVALID);
    }
  });

  it('IO_READ_FAILED：缺文件 / 不可读 / 适配器缺失归 IO', () => {
    const cases = [
      Object.assign(new Error('A requested file or directory could not be found'), { name: 'NotFoundError' }),
      new Error('convert: 必须提供有效的 io 适配器 (openReader/createWriter)'),
      new Error('读取失败：blob 不可读'),
    ];
    for (const err of cases) {
      expect(classifyTaskError(err, TASK_STAGES.READ).code).toBe(DIAG_CODES.IO_READ_FAILED);
    }
  });

  it('UNKNOWN：无特征且阶段无专用语义时不猜', () => {
    const diag = classifyTaskError(new Error('something odd happened'), TASK_STAGES.CONVERT);
    expect(diag.code).toBe(DIAG_CODES.UNKNOWN);
    expect(diag.stage).toBe(TASK_STAGES.CONVERT);
  });

  it('阶段兜底只在语义等价时生效', () => {
    expect(classifyTaskError(new Error('odd'), TASK_STAGES.READ).code).toBe(DIAG_CODES.IO_READ_FAILED);
    expect(classifyTaskError(new Error('odd'), TASK_STAGES.WORKER).code).toBe(DIAG_CODES.WORKER_CRASH);
  });

  it('输入形态兼容：字符串 / DOMException / cause 链', () => {
    expect(classifyTaskError('CRC error in entry', TASK_STAGES.READ).code).toBe(DIAG_CODES.CORRUPT_ARCHIVE);
    expect(classifyTaskError(new DOMException('The user aborted a request.', 'AbortError')).reason)
      .toContain('暂停');
    const wrapped = new Error('转换失败', { cause: new Error('QuotaExceededError: quota exceeded') });
    expect(classifyTaskError(wrapped, TASK_STAGES.STORE).code).toBe(DIAG_CODES.STORAGE_QUOTA);
  });

  it('已诊断对象原样透传，不被二次分类洗掉', () => {
    const first = classifyTaskError(new Error('CRC mismatch'), TASK_STAGES.READ);
    const second = classifyTaskError(first);
    expect(second.code).toBe(first.code);
    expect(second.reason).toBe(first.reason);
    expect(second.stage).toBe(first.stage);
  });

  it('中止不是失败：明确标注任务已暂停或中止', () => {
    const err = new DOMException('转换任务已被中止/暂停', 'AbortError');
    expect(isAbortError(err)).toBe(true);
    expect(isAbortError(new Error('x'))).toBe(false);
    const diag = classifyTaskError(err, TASK_STAGES.CONVERT);
    expect(diag.reason).toContain('中止');
    expect(diag.code).not.toBe(DIAG_CODES.CORRUPT_ARCHIVE);
  });

  it('entryName：context 优先于 err 自带字段，并进入 detail', () => {
    const err = Object.assign(new Error('读取失败'), { entryName: 'from-err.json' });
    const diag = classifyTaskError(err, TASK_STAGES.READ, { entryName: 'characters/a.png' });
    expect(diag.entryName).toBe('characters/a.png');
    expect(diag.detail).toContain('characters/a.png');
    expect(diag.reason).toContain('characters/a.png');
  });

  it('detail 单行化且不超长', () => {
    const long = new Error(`boom\n${'x'.repeat(2000)}`);
    const diag = classifyTaskError(long, TASK_STAGES.CONVERT);
    expect(diag.detail).not.toContain('\n');
    expect(diag.detail.length).toBeLessThanOrEqual(500);
  });

  it('阶段别名归一，未知阶段原样保留', () => {
    expect(classifyTaskError(new Error('x'), 'splitting').stage).toBe(TASK_STAGES.SPLIT);
    expect(classifyTaskError(new Error('x'), 'custom-stage').stage).toBe('custom-stage');
    expect(classifyTaskError(new Error('x')).stage).toBe(TASK_STAGES.UNKNOWN);
  });
});

describe('inspectSplitCompleteness · 分卷预检', () => {
  it('part1 单包且卷总数未知：不拦截，只软标记', () => {
    const single = { name: 'SillyTavern_default-user_part1_2026-12-02_053012.zip', metadata: {} };
    const result = inspectSplitCompleteness(single, [single]);
    expect(result.complete).toBe(true);
    expect(result.suspected).toBe(true);
    expect(result.missingParts).toEqual([]);
    expect(result.presentParts).toEqual([1]);
    expect(result.hint).toBe('');
  });

  it('part1 单包但已知 partTotal=4：报缺 part2、part3、part4', () => {
    const single = part(1, 4);
    const result = inspectSplitCompleteness(single, [single]);
    expect(result.complete).toBe(false);
    expect(result.isSplitPart).toBe(true);
    expect(result.partTotal).toBe(4);
    expect(result.presentParts).toEqual([1]);
    expect(result.missingParts).toEqual([2, 3, 4]);
    expect(result.hint).toContain('part2');
    expect(result.suspected).toBe(false);
  });

  it('齐套分卷（同 splitId）判定完整', () => {
    const all = [part(1, 3), part(2, 3), part(3, 3)];
    for (const pkg of all) {
      const result = inspectSplitCompleteness(pkg, all);
      expect(result.complete).toBe(true);
      expect(result.presentParts).toEqual([1, 2, 3]);
      expect(result.missingParts).toEqual([]);
      expect(result.isSplitPart).toBe(true);
    }
  });

  it('齐套分卷（只有文件名，没有 metadata）也能识别为同组', () => {
    const all = [
      { name: 'SillyTavern_default-user_part1_2026-12-02_053012.zip' },
      { name: 'SillyTavern_default-user_part2_2026-12-02_053041.zip' },
    ];
    const result = inspectSplitCompleteness(all[0], all);
    expect(result.presentParts).toEqual([1, 2]);
    expect(result.complete).toBe(true);
  });

  it('缺中间卷时精确列出缺号', () => {
    const p1 = part(1, 3);
    const p3 = part(3, 3);
    const result = inspectSplitCompleteness(p1, [p1, p3]);
    expect(result.complete).toBe(false);
    expect(result.presentParts).toEqual([1, 3]);
    expect(result.missingParts).toEqual([2]);
  });

  it('不同 splitId 的包不算同组，不会把别的批次卷填进来', () => {
    const mine = part(1, 3, 'split-A');
    const foreign = part(2, 3, 'split-B');
    const result = inspectSplitCompleteness(mine, [mine, foreign]);
    expect(result.complete).toBe(false);
    expect(result.presentParts).toEqual([1]);
    expect(result.missingParts).toEqual([2, 3]);
  });

  it('非分卷包（普通文件名）判定完整且不标记', () => {
    const pkg = { name: 'backup-2026-12-02.zip', metadata: { importedAt: 1 } };
    const result = inspectSplitCompleteness(pkg, [pkg]);
    expect(result.complete).toBe(true);
    expect(result.isSplitPart).toBe(false);
    expect(result.suspected).toBe(false);
    expect(result.presentParts).toEqual([]);
    expect(result.partTotal).toBeNull();
  });

  it('只有 part2、卷总数未知：必然缺 part1', () => {
    const p2 = { name: 'SillyTavern_default-user_part2_2026-12-02_053100.zip' };
    const result = inspectSplitCompleteness(p2, [p2]);
    expect(result.complete).toBe(false);
    expect(result.missingParts).toEqual([1]);
  });

  it('支持包内清单（splitManifest）补齐卷号与总数', () => {
    const pkg = { name: 'anything.zip', metadata: { splitManifest: { splitId: 's-9', partIndex: 1, partTotal: 2 } } };
    const result = inspectSplitCompleteness(pkg, [pkg]);
    expect(result.isSplitPart).toBe(true);
    expect(result.splitId).toBe('s-9');
    expect(result.partTotal).toBe(2);
    expect(result.missingParts).toEqual([2]);
  });

  it('容错：null pkg / 非数组列表 / 脏字段不抛', () => {
    expect(inspectSplitCompleteness(null).complete).toBe(true);
    expect(inspectSplitCompleteness({ name: 'a_part1.zip' }, 'not-an-array').complete).toBe(true);
    const dirty = { name: 'x_part1.zip', metadata: { partIndex: '0', partTotal: -3 } };
    const result = inspectSplitCompleteness(dirty, [dirty]);
    expect(result.partTotal).toBeNull();
    expect(result.presentParts).toEqual([1]);
  });

  it('presentParts 已去重且升序', () => {
    const all = [part(2, 3), part(1, 3), part(2, 3)];
    const result = inspectSplitCompleteness(all[0], all);
    expect(result.presentParts).toEqual([1, 2]);
  });
});

describe('formatQueueErrorText · 队列文案', () => {
  it('单行输出，原因与建议都在', () => {
    const diag = classifyTaskError(new Error('[worker-client] Worker 加载失败'), TASK_STAGES.WORKER);
    const text = formatQueueErrorText(diag);
    expect(text).not.toContain('\n');
    expect(text).toContain(diag.reason);
    expect(text.length).toBeLessThanOrEqual(160);
  });

  it('禁括号与分号：替换为中文逗号', () => {
    const text = formatQueueErrorText({
      code: DIAG_CODES.CORRUPT_ARCHIVE,
      reason: '压缩包损坏（CRC 不符）；请重试',
      hint: '重新导出',
    });
    expect(text).not.toMatch(/[（）()；;]/);
    expect(text).toContain('压缩包损坏');
  });

  it('没有 hint 时只输出原因', () => {
    const text = formatQueueErrorText({ code: DIAG_CODES.UNKNOWN, reason: '未识别的错误', hint: '' });
    expect(text).toBe('未识别的错误');
  });

  it('容错：null / 字符串 / 脏对象都返回可读文本', () => {
    expect(formatQueueErrorText(null)).toBeTruthy();
    expect(formatQueueErrorText('纯文本错误')).toBe('纯文本错误');
    expect(formatQueueErrorText({})).toBeTruthy();
    expect(formatQueueErrorText(42)).toBeTruthy();
  });

  it('未知 code 退回 UNKNOWN 文案而不是丢空', () => {
    const text = formatQueueErrorText({ code: 'NOT_A_CODE', reason: '', hint: '' });
    expect(text).toContain('未识别');
  });

  it('缺卷文案带卷号且不重复啰嗦', () => {
    const single = part(1, 3);
    const inspection = inspectSplitCompleteness(single, [single]);
    const diag = classifyTaskError(new Error('precheck'), TASK_STAGES.PREFLIGHT, { splitInspection: inspection });
    const text = formatQueueErrorText(diag);
    expect(text).toContain('part2');
    expect(text).not.toContain('建议');
    expect(text).not.toContain('\n');
  });
});
