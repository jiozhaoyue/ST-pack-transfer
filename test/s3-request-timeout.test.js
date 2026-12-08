import { describe, expect, it } from 'vitest';
import { createS3Client } from '../src/core/s3-client.js';

/**
 * 2026-12-08 实修缺陷的回归锁：S3 请求超时必须覆盖**签名 + 请求**整段。
 *
 * 真实故障：签名（多次 `crypto.subtle.digest/sign`）是异步的，
 * 旧实现只用 `setTimeout(() => controller.abort(), limit)` 包 fetch，
 * 定时器在**签名阶段**到点时还没有 fetch 可 abort ⇒ Promise 永不 settle。
 * 表现：`headObject()` 在 `timeoutMs: 5` 下永久 pending，全量测试里表现为超时失败。
 * 探针实测（修复前）：脚本打印 "unsettled top-level await" 并卡死；
 * 探针实测（修复后）：`{"ok":false,"code":"timeout"}`，耗时 16ms。
 */
describe('S3 请求超时覆盖签名阶段（2026-12-08 缺陷回归）', () => {
  const config = {
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    region: 'us-east-1',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    pathStyle: true,
  };

  /** 永不响应的 fetch：只有 abort 才 reject。 */
  const hangingFetch = (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });

  it('timeoutMs 极小时 headObject 仍必须收敛为 timeout（不永久 pending）', async () => {
    const client = createS3Client({ config, fetchImpl: hangingFetch, timeoutMs: 5 });
    const started = Date.now();
    const result = await client.headObject('a.zip');
    const cost = Date.now() - started;

    expect(result.ok).toBe(false);
    expect(result.code).toBe('timeout');
    // 必须真的收敛（有界），而不是靠测试超时兜底
    expect(cost).toBeLessThan(2000);
  });

  /* 1000 页有界遍历是真实的耗时任务（全量并发跑时实测 3–5s），
     默认 5s 死线在满载下会误报超时。显式放宽到 20s，断言语义不变：
     仍然必须恰好 1000 页、truncated=true（证明有界而不是靠测试超时兜底）。 */
  it('listObjects 多页遍历有界完成（1000 页上限下不卡死）', async () => {
    const pageXml = (n) => '<?xml version="1.0"?><ListBucketResult>'
      + `<IsTruncated>${n < 1200}</IsTruncated>`
      + `<NextContinuationToken>t${n}</NextContinuationToken>`
      + `<Contents><Key>k${n}</Key><Size>1</Size></Contents>`
      + '</ListBucketResult>';
    let calls = 0;
    const client = createS3Client({
      config,
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, headers: new Map(), text: async () => pageXml(calls) };
      },
    });
    const out = await client.listObjects('');
    expect(out.ok).toBe(true);
    expect(out.pages).toBe(1000);
    expect(out.truncated).toBe(true);
  }, 20_000);

  it('外部取消仍优先判为 aborted（不被超时归类污染）', async () => {
    const controller = new AbortController();
    const client = createS3Client({ config, fetchImpl: hangingFetch, timeoutMs: 60_000 });
    const pending = client.headObject('a.zip', { signal: controller.signal });
    controller.abort();
    const result = await pending;
    expect(result.code).toBe('aborted');
  });
});
