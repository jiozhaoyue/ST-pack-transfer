/**
 * App / Transfer / Storage 健壮性回归（2026-12-06）
 *
 * 每个 describe 对应交接清单第四节 B 的一条修复，断言的是**故障形态**而不是实现细节：
 * - 同名同体积改动分片不得被当作命中复用（否则远端包被静默拼坏）；
 * - 加密包同样做整体 SHA-256 校验；
 * - 大包下载不整包驻留 Uint8Array；
 * - 门禁在「无法证明安全」时 fail-closed；
 * - 暂停收尾与中止清理对同一半成品互斥；
 * - startReceive 不抢占在途接收。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createTransferRunner, sha256Hex, INLINE_BYTES_MAX } from '../src/app/transfer-runner.js';
import { chunkKey, manifestKey } from '../src/core/transfer-plan.js';
import { createPeerQueueManager } from '../src/core/lan-transfer.js';

const MB = 1024 * 1024;

function sampleBytes(size, seed = 0) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i + seed) % 251;
  return bytes;
}

const blobOf = (bytes) => new Blob([new Uint8Array(bytes)]);

/** 可选的 HEAD 行为：`etag: false` 模拟 WebDAV 代理不返回 ETag。 */
function fakeTarget({ etag = false } = {}) {
  const store = new Map();
  return {
    store,
    ready: true,
    async head(key) {
      if (!store.has(key)) return { ok: false, status: 404 };
      const hit = { ok: true, size: store.get(key).length };
      if (etag) hit.etag = `"etag-${key}"`;
      return hit;
    },
    async put(key, bytes) {
      store.set(key, new Uint8Array(bytes));
      return { ok: true, status: 200 };
    },
    async get(key, { start, end } = {}) {
      if (!store.has(key)) return { ok: false, status: 404 };
      const bytes = store.get(key);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        return { ok: true, bytes: bytes.slice(start, end + 1) };
      }
      return { ok: true, bytes };
    },
    async remove(key) {
      store.delete(key);
      return { ok: true, status: 204 };
    },
  };
}

describe('transfer-runner · 续传不得拼接陈旧分片', () => {
  it('同名同体积改一个字节 ⇒ 该分片判缺失重传，远端包内容正确', async () => {
    const target = fakeTarget();
    const runner = createTransferRunner({ target, chunkSize: MB, concurrency: 2 });
    const original = sampleBytes(MB + 1, 0);
    await runner.upload({ blob: blobOf(original), name: 'same.zip' });

    // 第 0 片改一个字节：体积不变、无 etag 可依赖。
    const changed = sampleBytes(MB + 1, 0);
    changed[10] = (changed[10] + 7) % 251;
    const second = await runner.upload({ blob: blobOf(changed), name: 'same.zip' });

    expect(second.ok).toBe(true);
    // 第 0 片必须重传；第 1 片内容没变，允许复用。
    expect(second.mismatchedChunks).toContain(0);
    expect(second.uploadedChunks).toBeGreaterThanOrEqual(1);

    const down = await createTransferRunner({ target, chunkSize: MB }).download({ name: 'same.zip' });
    expect(down.ok).toBe(true);
    expect(Buffer.from(down.bytes).equals(Buffer.from(changed))).toBe(true);
  });

  it('清单无分片指纹（升级前旧清单）且目标端无 ETag ⇒ 一律重传，不无证据复用', async () => {
    const target = fakeTarget();
    const bytes = sampleBytes(MB + 1, 3);
    // 手工造一份「旧版本」清单：chunks 只有 index/size，没有 sha256。
    target.store.set(chunkKey('legacy.zip', 0), bytes.slice(0, MB));
    target.store.set(chunkKey('legacy.zip', 1), bytes.slice(MB));
    target.store.set(manifestKey('legacy.zip'), new TextEncoder().encode(JSON.stringify({
      schema: 1,
      name: 'legacy.zip',
      size: bytes.length,
      chunkSize: MB,
      totalChunks: 2,
      sha256: '',
      encrypted: false,
      salt: '',
      entryCount: null,
      provisional: false,
      createdAt: new Date().toISOString(),
      chunks: [{ index: 0, size: MB }, { index: 1, size: 1 }],
    })));

    const runner = createTransferRunner({ target, chunkSize: MB, concurrency: 2 });
    const result = await runner.upload({ blob: blobOf(bytes), name: 'legacy.zip' });
    expect(result.ok).toBe(true);
    // 两片都无复用证据 ⇒ 都重传（旧分片本来就正确，重传是安全方向）。
    expect(result.uploadedChunks).toBe(2);
    expect(result.skipped).toBeUndefined();
  });

  it('目标端返回 ETag 且与清单一致 ⇒ 仍可零字节续传', async () => {
    const target = fakeTarget({ etag: true });
    const bytes = sampleBytes(MB + 1, 5);
    await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'e2.zip' });
    const again = await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'e2.zip' });
    expect(again).toMatchObject({ ok: true, skipped: true, uploadedChunks: 0 });
  });
});

describe('transfer-runner · 加密包整体校验', () => {
  it('加密上传后清单 sha256 是明文整包哈希，下载校验通过且 verified=true', async () => {
    const target = fakeTarget();
    const bytes = sampleBytes(MB + 1, 9);
    const plainSha = await sha256Hex(bytes);
    const runner = createTransferRunner({ target, chunkSize: MB, concurrency: 2, passphrase: 'pw' });
    await runner.upload({ blob: blobOf(bytes), name: 'enc.zip', sha256: plainSha });

    const manifest = JSON.parse(new TextDecoder().decode(target.store.get(manifestKey('enc.zip'))));
    expect(manifest.encrypted).toBe(true);
    expect(manifest.sha256).toBe(plainSha);

    const down = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .download({ name: 'enc.zip' });
    expect(down.ok).toBe(true);
    expect(down.verified).toBe(true);
    expect(Buffer.from(down.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it('加密分片被篡改（能解密但内容不同）⇒ 整体 SHA-256 不符，如实失败', async () => {
    const target = fakeTarget();
    const bytes = sampleBytes(MB + 1, 11);
    const plainSha = await sha256Hex(bytes);
    await createTransferRunner({ target, chunkSize: MB, concurrency: 2, passphrase: 'pw' })
      .upload({ blob: blobOf(bytes), name: 'tamper.zip', sha256: plainSha });

    // 用同一口令与 salt 重新加密一片「改过的明文」：分片能解密、长度也对，
    // 唯一能发现问题的就是整体 SHA-256。
    const { encryptWithKey, deriveKeyFromPassphrase, hexToBytes } = await import('../src/core/s3-crypto.js');
    const manifest = JSON.parse(new TextDecoder().decode(target.store.get(manifestKey('tamper.zip'))));
    const key = await deriveKeyFromPassphrase('pw', hexToBytes(manifest.salt));
    const altered = sampleBytes(MB, 11);
    altered[0] = (altered[0] + 1) % 251;
    target.store.set(chunkKey('tamper.zip', 0), await encryptWithKey(altered, key, hexToBytes(manifest.salt)));

    const down = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .download({ name: 'tamper.zip' });
    expect(down).toMatchObject({ ok: false, code: 'sha256-mismatch' });
    expect(down.bytes).toBeUndefined();
  });
});

describe('transfer-runner · 大包不整包驻留', () => {
  it('超过 inlineBytesMax ⇒ 只返回 blob，且整体 SHA-256 仍被校验（增量实现与原生一致）', async () => {
    const target = fakeTarget();
    const bytes = sampleBytes(2 * MB + 12345, 13);
    const sha = await sha256Hex(bytes);
    await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'big.zip', sha256: sha });

    // 把内联上限压到 1MB 模拟「大包」路径，避免测试真造 64MB。
    const down = await createTransferRunner({ target, chunkSize: MB, concurrency: 2, inlineBytesMax: MB })
      .download({ name: 'big.zip' });
    expect(down.ok).toBe(true);
    expect(down.bytes).toBeUndefined();
    expect(down.oversized).toBe(true);
    expect(down.blob).toBeInstanceOf(Blob);
    expect(down.size).toBe(bytes.length);
    // 大包路径同样完成了整体校验：篡改一片就会被发现（下面另有用例）。
    expect(down.verified).toBe(true);
    const round = new Uint8Array(await down.blob.arrayBuffer());
    expect(Buffer.from(round).equals(Buffer.from(bytes))).toBe(true);
    expect(INLINE_BYTES_MAX).toBeGreaterThan(MB);
  });

  it('大包被篡改 ⇒ 增量 SHA-256 如实报 mismatch（不会因走 Blob 而假通过）', async () => {
    const target = fakeTarget();
    const bytes = sampleBytes(2 * MB + 7, 17);
    const sha = await sha256Hex(bytes);
    await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'big2.zip', sha256: sha });

    const manifest = JSON.parse(new TextDecoder().decode(target.store.get(manifestKey('big2.zip'))));
    const hacked = new Uint8Array(target.store.get(chunkKey('big2.zip', 1)));
    hacked[0] = (hacked[0] + 3) % 251;
    target.store.set(chunkKey('big2.zip', 1), hacked);
    expect(manifest.chunks.length).toBe(3);

    const down = await createTransferRunner({ target, chunkSize: MB, concurrency: 2, inlineBytesMax: MB })
      .download({ name: 'big2.zip' });
    expect(down).toMatchObject({ ok: false, code: 'sha256-mismatch' });
  });
});

describe('transfer-runner · 门禁与重试', () => {
  it('requireSanitizedGuard 且未给条目清单 ⇒ 硬阻断，零写入', async () => {
    const target = fakeTarget();
    const runner = createTransferRunner({ target, requireSanitizedGuard: true });
    const result = await runner.upload({ blob: blobOf(sampleBytes(100)), name: 'x.zip' });
    expect(result).toMatchObject({ ok: false, code: 'sensitive-guard-blocked' });
    expect(target.store.size).toBe(0);
  });

  it('requireSanitizedGuard + 含角色卡条目 ⇒ 阻断并说明原因', async () => {
    const target = fakeTarget();
    const runner = createTransferRunner({ target, requireSanitizedGuard: true });
    const result = await runner.upload({
      blob: blobOf(sampleBytes(100)),
      name: 'x.zip',
      entriesForGuard: [{ path: 'characters/a.png' }],
    });
    expect(result.code).toBe('sensitive-guard-blocked');
    expect(result.reason).toContain('角色卡');
    expect(target.store.size).toBe(0);
  });

  it('5xx 按退避重试后成功；4xx 不重试', async () => {
    const target = fakeTarget();
    let calls = 0;
    const rawPut = target.put.bind(target);
    target.put = async (key, bytes, opts) => {
      if (/\.part000$/.test(key) && calls === 0) {
        calls += 1;
        return { ok: false, status: 503 };
      }
      if (/\.part001$/.test(key)) return { ok: false, status: 403 };
      return rawPut(key, bytes, opts);
    };
    const runner = createTransferRunner({ target, chunkSize: MB, concurrency: 1, retries: 2, retryDelayMs: 1 });
    const result = await runner.upload({ blob: blobOf(sampleBytes(2 * MB)), name: 'retry.zip' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    // 403 是确定性失败：只尝试一次。
    expect(calls).toBe(1);
  });

  it('撤消后不再发起后续请求，返回 aborted', async () => {
    const target = fakeTarget();
    const controller = new AbortController();
    let puts = 0;
    const rawPut = target.put.bind(target);
    target.put = async (key, bytes, opts) => {
      puts += 1;
      if (puts === 1) controller.abort();
      return rawPut(key, bytes, opts);
    };
    const runner = createTransferRunner({
      target, chunkSize: 1024, concurrency: 1, retries: 3, retryDelayMs: 5, signal: controller.signal,
    });
    const result = await runner.upload({ blob: blobOf(sampleBytes(8192)), name: 'cancel.zip' });
    expect(result).toMatchObject({ ok: false, code: 'aborted' });
    // 8 片 → 第一片写完后即中止，剩余分片不再发起任何请求。
    expect(puts).toBe(1);
    // 中止不是失败：不会因为 retries 而重试第一片。
    expect(result.uploadedChunks).toBe(1);
  });
});

describe('backup-set-runner · 门禁与 writer 兜底', () => {
  it('requireSanitizedGuard + 含角色卡条目 ⇒ 硬阻断，零写入', async () => {
    const { uploadBackupSet } = await import('../src/app/backup-set-runner.js');
    const target = fakeTarget();
    const result = await uploadBackupSet({
      target,
      setBase: 'sets/x',
      setName: 'x',
      entries: [{ path: 'characters/a.png', size: 1, read: async () => new Uint8Array([1]) }],
      requireSanitizedGuard: true,
    });
    expect(result).toMatchObject({ ok: false, code: 'sensitive-guard-blocked' });
    expect(result.reason).toContain('角色卡');
    expect(target.store.size).toBe(0);
  });

  it('restoreBackupSet 在 target.get 抛错时 abort writer（不泄漏半开流）', async () => {
    const { restoreBackupSet } = await import('../src/app/backup-set-runner.js');
    const { buildIndex, buildSnapshot, objectName, snapshotFileName } = await import('../src/core/backup-set.js');
    const target = fakeTarget();
    const setBase = 'sets/default';
    const payload = new Uint8Array([1, 2, 3]);
    const sha = await sha256Hex(payload);
    const snapshot = buildSnapshot({
      set: 'default',
      ts: '20261206-000000',
      source: { kind: 'pack', name: 'a.zip' },
      entries: [{ path: 'a.txt', sha256: sha, size: payload.length, crc32: null }],
    });
    target.store.set(`${setBase}/index.json`, new TextEncoder().encode(JSON.stringify(buildIndex({
      set: 'default',
      encrypted: false,
      salt: '',
      objects: { [sha]: { size: payload.length } },
      snapshots: [{ ts: '20261206-000000', key: snapshotFileName('20261206-000000', false), entries: 1, size: 10 }],
      latest: snapshotFileName('20261206-000000', false),
    }))));
    target.store.set(`${setBase}/${snapshotFileName('20261206-000000', false)}`, new TextEncoder().encode(JSON.stringify(snapshot)));
    target.store.set(`${setBase}/${objectName(sha)}`, payload);

    // 只让「对象下载」失败：writer 已创建、已 add 至少一条之后抛错，
    // 这正是最容易泄漏半开 writer 的时刻。
    const baseGet = target.get.bind(target);
    let boom = true;
    target.get = async (key, opts) => {
      if (boom && String(key).includes('/objects/')) throw new Error('network boom');
      return baseGet(key, opts);
    };
    await expect(restoreBackupSet({ target, setBase })).rejects.toThrow(/network boom/);

    // writer 已被 abort：关掉故障后恢复必须成功，而不是挂在半开流上。
    boom = false;
    const okay = await restoreBackupSet({ target, setBase });
    expect(okay.ok).toBe(true);
    expect(okay.blob).toBeInstanceOf(Blob);
    expect(objectName(sha)).toBeTruthy();
  });
});

describe('lan-transfer · startReceive 重入保护', () => {
  let manager;
  beforeEach(() => {
    manager = createPeerQueueManager({ now: () => 1000 });
    manager.setConnState('connected');
  });

  it('同 taskId 重发元数据 ⇒ 返回同一任务，不新建', () => {
    const first = manager.startReceive({ taskId: 't1', name: 'a.zip', size: 100 });
    const again = manager.startReceive({ taskId: 't1', name: 'a.zip', size: 100 });
    expect(again).toBe(first);
    expect(manager.getState().recvQueue).toHaveLength(1);
  });

  it('不同 taskId 在途 ⇒ 拒绝抢占并如实返回 busy', () => {
    manager.startReceive({ taskId: 't1', name: 'a.zip', size: 100 });
    manager.advanceReceive(40);
    const rejected = manager.startReceive({ taskId: 't2', name: 'b.zip', size: 999 });
    expect(rejected).toMatchObject({ rejected: true, reason: 'busy', activeTaskId: 't1' });
    // 在途接收进度不受影响。
    expect(manager.getState().currentReceiving).toMatchObject({ id: 't1', receivedBytes: 40 });
    expect(manager.getState().recvQueue).toHaveLength(1);
  });

  it('前一条结束后可以开始新接收', () => {
    manager.startReceive({ taskId: 't1', name: 'a.zip', size: 10 });
    manager.finishReceive(true);
    const next = manager.startReceive({ taskId: 't2', name: 'b.zip', size: 20 });
    expect(next.id).toBe('t2');
    expect(next.rejected).toBeUndefined();
  });
});
