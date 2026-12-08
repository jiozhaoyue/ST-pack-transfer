import { describe, expect, it } from 'vitest';
import {
  deserializeWorkerError,
  serializeCauseChain,
  serializeScene,
  serializeWorkerError,
} from '../src/core/error-codec.js';

/**
 * 2026-12-08：Worker 错误负载必须**无损透传**结构化现场。
 *
 * 旧实现的失败面：Worker 内抛的错只带回 `error` 文本 + 少量字段，
 * 于是「同一次失败在 Worker 侧日志与主线程队列里对不上」「跨面板无法按 id 过滤」。
 * 这里逐字段锁住：payload 必须可结构化克隆，且反序列化后主线程能拿到同样的现场。
 */
describe('serializeWorkerError · 结构化负载可克隆且无损', () => {
  it('基础字段：error / errorName / code / stage / entryName / stack', () => {
    const err = Object.assign(new TypeError('zip 写入失败（2 个条目）'), {
      code: 'IO_WRITE_FAILED',
      stage: 'entry-write',
      entryName: 'characters/a.png',
      stack: 'TypeError: boom\n  at x',
    });
    const payload = serializeWorkerError(err);
    expect(payload.error).toContain('zip 写入失败');
    expect(payload.errorName).toBe('TypeError');
    expect(payload.code).toBe('IO_WRITE_FAILED');
    expect(payload.stage).toBe('entry-write');
    expect(payload.entryName).toBe('characters/a.png');
    expect(payload.stack).toContain('TypeError: boom');
    // 可结构化克隆（不可克隆对象会让 postMessage 同步抛 DataCloneError）
    expect(() => structuredClone(payload)).not.toThrow();
  });

  it('correlationId 透传：调用方显式值优先，异常自带次之，缺失不写键', () => {
    const withCtx = serializeWorkerError(new Error('x'), { correlationId: 'cid-7' });
    expect(withCtx.correlationId).toBe('cid-7');

    const own = Object.assign(new Error('x'), { correlationId: 'cid-err' });
    expect(serializeWorkerError(own).correlationId).toBe('cid-err');
    // 显式优先于自带
    expect(serializeWorkerError(own, { correlationId: 'cid-ctx' }).correlationId).toBe('cid-ctx');

    expect(serializeWorkerError(new Error('x'))).not.toHaveProperty('correlationId');
  });

  it('context 现场被保留（HTTP 状态 / 条目名 / 分片索引 / 目标平台）', () => {
    const payload = serializeWorkerError(new Error('x'), {
      context: {
        status: 412,
        entryName: 'settings.json',
        partIndex: 2,
        partTotal: 5,
        target: 'st',
        durationMs: 1234,
      },
    });
    expect(payload.context).toEqual({
      status: 412, entryName: 'settings.json', partIndex: 2, partTotal: 5, target: 'st', durationMs: 1234,
    });
    expect(() => structuredClone(payload)).not.toThrow();
  });

  it('causeChain 逐层保留到根因', () => {
    const root = Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' });
    const mid = new Error('写入失败', { cause: root });
    const payload = serializeWorkerError(mid, { code: 'IO_WRITE_FAILED' });
    expect(Array.isArray(payload.causeChain)).toBe(true);
    expect(payload.causeChain[0].message).toBe('磁盘已满');
    expect(payload.causeChain[0].code).toBe('ENOSPC');
    expect(() => structuredClone(payload)).not.toThrow();
  });

  it('未知 code 不被当成稳定码搬运（不编造）', () => {
    const err = Object.assign(new Error('x'), { code: 'SOME_DOM_CODE' });
    expect(serializeWorkerError(err)).not.toHaveProperty('code');
    // 显式给出的已知码仍然生效
    expect(serializeWorkerError(err, { code: 'ENTRY_FAILED' }).code).toBe('ENTRY_FAILED');
  });

  it('字符串异常也带上全部显式上下文', () => {
    const payload = serializeWorkerError('纯文本失败', {
      code: 'WORKER_CRASH',
      stage: 'worker-load',
      entryName: 'a.zip',
      correlationId: 'cid-s',
    });
    expect(payload).toMatchObject({
      error: '纯文本失败', code: 'WORKER_CRASH', stage: 'worker-load',
      entryName: 'a.zip', correlationId: 'cid-s',
    });
  });
});

describe('deserializeWorkerError · 主线程无损取回', () => {
  it('还原 code / stage / entryName / correlationId / context / causeChain / workerStack', () => {
    const payload = serializeWorkerError(
      Object.assign(new Error('写入失败', { cause: new Error('配额耗尽') }), {
        code: 'IO_WRITE_FAILED',
        stage: 'writer-close',
        entryName: 'b.json',
        stack: 'at y',
      }),
      { correlationId: 'cid-9', context: { partIndex: 3, partTotal: 4 } },
    );
    const err = deserializeWorkerError(payload);
    expect(err.message).toBe('写入失败');
    expect(err.name).toBe('Error'); // 不跨线程污染 name（AbortError 判定依赖它）
    expect(err.code).toBe('IO_WRITE_FAILED');
    expect(err.stage).toBe('writer-close');
    expect(err.entryName).toBe('b.json');
    expect(err.correlationId).toBe('cid-9');
    expect(err.context).toEqual({ partIndex: 3, partTotal: 4 });
    expect(err.causeChain[0].message).toBe('配额耗尽');
    expect(err.workerStack).toBe('at y');
  });

  it('负载缺字段时用 fallback 兜底，且不伪造 context', () => {
    const err = deserializeWorkerError({ error: 'x' }, { correlationId: 'cid-fb', code: 'UNKNOWN' });
    expect(err.correlationId).toBe('cid-fb');
    expect(err.code).toBe('UNKNOWN');
    expect(err).not.toHaveProperty('context');
    expect(err).not.toHaveProperty('causeChain');
  });

  it('脏负载不抛错（null / 数组 / 未知形状）', () => {
    for (const bad of [null, undefined, [], 42, { error: 123 }, { causeChain: 'nope' }]) {
      expect(() => deserializeWorkerError(bad)).not.toThrow();
      expect(deserializeWorkerError(bad)).toBeInstanceOf(Error);
    }
  });
});

describe('serializeScene / serializeCauseChain · 有界与循环安全', () => {
  it('深度有界：超过上限折叠为 [DEEP]', () => {
    let deep = { v: 1 };
    for (let i = 0; i < 8; i += 1) deep = { child: deep };
    const out = serializeScene(deep);
    expect(JSON.stringify(out)).toContain('[DEEP]');
  });

  it('循环引用折叠为 [Circular]，不爆栈', () => {
    const a = { name: 'a' };
    a.self = a;
    const out = serializeScene(a);
    expect(out.self).toBe('[Circular]');
  });

  it('不可克隆值转描述性字符串（不静默丢弃）', () => {
    const out = serializeScene({ fn: () => {}, big: 10n });
    expect(out.fn).toContain('[Function');
    expect(out.big).toBe('10n');
  });

  it('自引用 cause 链在有限步内终止', () => {
    const err = new Error('self');
    err.cause = err;
    const chain = serializeCauseChain(err);
    expect(chain.length).toBeLessThanOrEqual(2);
    expect(chain.some((c) => c.name === 'Circular')).toBe(true);
  });
});
