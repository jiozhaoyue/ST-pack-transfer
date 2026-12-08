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

/** 可选的 HEAD 行为：`etag: false` 模拟 WebDAV 代理不返回 ETag；`weakEtag: true` 模拟弱校验服务端。 */
function fakeTarget({ etag = false, weakEtag = false } = {}) {
  const store = new Map();
  return {
    store,
    ready: true,
    async head(key) {
      if (!store.has(key)) return { ok: false, status: 404 };
      const hit = { ok: true, size: store.get(key).length };
      if (etag) hit.etag = `"etag-${key}"`;
      // 弱 ETag 服务端：HEAD 返回 `W/"abc"`（真实 WebDAV 的弱校验形态）。
      if (weakEtag) hit.etag = `W/"etag-${key}"`;
      return hit;
    },
    async put(key, bytes) {
      store.set(key, new Uint8Array(bytes));
      // 弱 ETag 服务端在 PUT 响应里同样回 `W/"…"`——修复前正是这里被存成脏值。
      if (weakEtag) return { ok: true, status: 200, etag: `W/"etag-${key}"` };
      if (etag) return { ok: true, status: 200, etag: `"etag-${key}"` };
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

  /**
   * #36 P1-4：弱 ETag（`W/"abc"`）服务端。
   *
   * 旧实现：PUT 响应侧的 etag 只 `replace(/^"|"$/g,'')` ⇒ 存成 `W/"abc`，
   * 而 HEAD 侧（webdav-client）归一成 `abc` ⇒ 续传比较必然不等 ⇒ **每次续传全量重传**。
   * 现在两侧都走 `normalizeETag`，弱 ETag 也必须命中零字节复用。
   */
  it('弱 ETag（W/"…"）服务端：第二次上传仍零字节复用，不再全量重传', async () => {
    const target = fakeTarget({ weakEtag: true });
    const bytes = sampleBytes(MB + 1, 7);
    const first = await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'weak.zip' });
    expect(first.ok).toBe(true);

    // 落盘清单里的 etag 必须是归一后的值（不含 W/ 与引号）。
    const manifest = JSON.parse(new TextDecoder().decode(target.store.get(manifestKey('weak.zip'))));
    expect(manifest.chunks.every((c) => c.etag && !String(c.etag).startsWith('W/'))).toBe(true);
    expect(manifest.chunks.every((c) => !String(c.etag).includes('"'))).toBe(true);

    const again = await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'weak.zip' });
    expect(again).toMatchObject({ ok: true, skipped: true, uploadedChunks: 0 });
  });

  /**
   * #36 P1-4 存量修复：旧清单里可能已经存下脏值 `W/"abc`（修复前写入的）。
   * 只修写入侧不够——存量清单必须也能被认出来，否则用户的旧包继续每次全量重传。
   */
  it('旧清单里的脏 etag（W/"abc）也能识别为同一分片（存量数据修复）', async () => {
    const bytes = sampleBytes(MB + 1, 9);
    const store = new Map();
    store.set(chunkKey('dirty.zip', 0), bytes.slice(0, MB));
    store.set(chunkKey('dirty.zip', 1), bytes.slice(MB));
    store.set(manifestKey('dirty.zip'), new TextEncoder().encode(JSON.stringify({
      schema: 1,
      name: 'dirty.zip',
      size: bytes.length,
      chunkSize: MB,
      totalChunks: 2,
      sha256: '',
      encrypted: false,
      salt: '',
      entryCount: null,
      provisional: false,
      createdAt: new Date().toISOString(),
      // 旧实现写下的形态：去掉了尾引号、留下了 W/ 前缀（值仍是服务端该对象的 etag 本体）。
      chunks: [
        { index: 0, size: MB, etag: `W/"etag-${chunkKey('dirty.zip', 0)}` },
        { index: 1, size: 1, etag: `W/"etag-${chunkKey('dirty.zip', 1)}` },
      ],
    })));

    const target = {
      store,
      ready: true,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        // HEAD 侧返回服务端原样的弱 ETag（webdav-client 会归一，这里模拟其输出契约）。
        return { ok: true, size: store.get(key).length, etag: `W/"etag-${key}"` };
      },
      async put(key, payload) { store.set(key, new Uint8Array(payload)); return { ok: true, status: 200 }; },
      async get(key) { return store.has(key) ? { ok: true, bytes: store.get(key) } : { ok: false, status: 404 }; },
      async remove(key) { store.delete(key); return { ok: true }; },
    };

    const result = await createTransferRunner({ target, chunkSize: MB, concurrency: 2 })
      .upload({ blob: blobOf(bytes), name: 'dirty.zip' });
    expect(result.ok).toBe(true);
    // 两片都被认出来 ⇒ 零上传；若比较不归一，这里会是 uploadedChunks=2。
    expect(result).toMatchObject({ skipped: true, uploadedChunks: 0 });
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

import {
  DEFAULT_DROP_PREFIXES,
  PROTECTED_PREFIXES,
  classifyPrunePath,
  isPlanDue,
  normalizeBackupPlan,
  resolveDropPrefixes,
} from '../src/core/backup-plans.js';
import {
  BACKUP_PLAN_REQUIRES_OPEN_PAGE,
  MAX_ATTEMPTS,
  ONLY_WHILE_PAGE_OPEN_NOTE,
  createBackupPlanRunner,
} from '../src/app/backup-plan-runner.js';
import { createAutoUpdateScheduler } from '../src/app/auto-update-scheduler.js';

/* ─────────── 控制器接线契约（impl-st-host-index 交付，见文件头说明） ─────────── */

const NOW = 1_700_000_000_000;

/** 造一个最小可用计划（走真源归一，不手搓半成品对象）。 */
function planOf(patch = {}) {
  return normalizeBackupPlan({
    id: 'plan-1',
    name: '夜间备份',
    enabled: true,
    schedule: { kind: 'interval', everyMin: 60 },
    ...patch,
  }, NOW);
}

describe('修剪偏好接线 · plan.prune.dropPrefixes 是唯一真源', () => {
  it('默认值恒等于 DEFAULT_DROP_PREFIXES（不静默改变既有语义）', () => {
    const plan = planOf();
    expect(plan.prune.dropPrefixes).toEqual([...DEFAULT_DROP_PREFIXES]);
    // 旧实现把 ['backups/', 'user/'] 写死在 index.js:1661；现在语义必须一致。
    expect(DEFAULT_DROP_PREFIXES).toEqual(['backups/', 'user/']);
  });

  it('自定义前缀生效：关掉 backups/ 后它不再被丢弃', () => {
    const plan = planOf({ prune: { dropPrefixes: ['user/'] } });
    expect(plan.prune.dropPrefixes).toEqual(['user/']);
    expect(classifyPrunePath('backups/x.json', plan)).toBe('kept');
    expect(classifyPrunePath('user/files/a.txt', plan)).toBe('dropped');
  });

  it('硬保护前缀不可被自定义丢弃覆盖（保护优先）', () => {
    // 恶意/误配：要求丢弃 chats/ 与整个根
    const plan = planOf({ prune: { dropPrefixes: ['chats/', '', 'group chats/'] } });
    for (const prefix of PROTECTED_PREFIXES) {
      expect(plan.prune.dropPrefixes).not.toContain(prefix);
    }
    expect(classifyPrunePath('chats/Alice/a.jsonl', plan)).toBe('protected');
    expect(classifyPrunePath('characters/Alice.png', plan)).toBe('protected');
    expect(classifyPrunePath('worlds/Lore.json', plan)).toBe('protected');
    expect(classifyPrunePath('group chats/g.jsonl', plan)).toBe('protected');
  });

  it('resolveDropPrefixes 逐条剔除冲突并留下可读原因', () => {
    const { prefixes, rejected } = resolveDropPrefixes(['backups/', 'chats/']);
    expect(prefixes).toEqual(['backups/']);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].prefix).toBe('chats/');
    expect(rejected[0].protectedBy).toBeTruthy();
  });

  it('大小写 / 反斜杠 / 缺尾斜杠归一后仍然生效（否则硬保护会静默失效）', () => {
    const plan = planOf({ prune: { dropPrefixes: ['Backups', 'user'] } });
    expect(classifyPrunePath('backups/x.json', plan)).toBe('dropped');
    expect(classifyPrunePath('user/files/a.txt', plan)).toBe('dropped');
    expect(classifyPrunePath('CHATS/Alice/a.jsonl', plan)).toBe('protected');
  });
});

describe('备份计划 · 调度语义（开放期 + 到点判定）', () => {
  it('硬声明「仅在页面打开期间生效」，且每条 onState 都带该声明', async () => {
    expect(BACKUP_PLAN_REQUIRES_OPEN_PAGE).toBe(true);
    expect(ONLY_WHILE_PAGE_OPEN_NOTE).toContain('页面打开');
    const states = [];
    const runner = createBackupPlanRunner({
      listPlans: async () => [],
      savePlan: async () => {},
      executePlan: async () => ({ ok: true }),
      isBusy: () => false,
      onState: (s) => states.push(s),
      now: () => NOW,
      setTimer: () => 1,
      clearTimer: () => {},
      visibility: () => 'visible',
    });
    await runner.tick({ trigger: 'test' });
    expect(states.length).toBeGreaterThan(0);
    for (const s of states) {
      expect(s.requiresOpenPage).toBe(true);
      expect(s.note).toBe(ONLY_WHILE_PAGE_OPEN_NOTE);
    }
    runner.dispose();
  });

  it('isBusy 为真时跳过而不是排队（防 N 个计划堆积成雪崩）', async () => {
    const executePlan = vi.fn(async () => ({ ok: true }));
    const runner = createBackupPlanRunner({
      listPlans: async () => [planOf({ nextRunAt: NOW - 1000 })],
      savePlan: async () => {},
      executePlan,
      isBusy: () => true,
      onState: () => {},
      now: () => NOW,
      setTimer: () => 1,
      clearTimer: () => {},
      visibility: () => 'visible',
    });
    const out = await runner.tick({ trigger: 'test' });
    expect(executePlan).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).toContain('busy');
    runner.dispose();
  });

  it('不可见时 tick 直接返回 hidden，零执行', async () => {
    const executePlan = vi.fn(async () => ({ ok: true }));
    const runner = createBackupPlanRunner({
      listPlans: async () => [planOf({ nextRunAt: NOW - 1000 })],
      savePlan: async () => {},
      executePlan,
      isBusy: () => false,
      onState: () => {},
      now: () => NOW,
      setTimer: () => 1,
      clearTimer: () => {},
      visibility: () => 'hidden',
    });
    const out = await runner.tick({ trigger: 'test' });
    expect(executePlan).not.toHaveBeenCalled();
    expect(out.skipped).toBe('hidden');
    runner.dispose();
  });

  it('失败重试上限 = 3，且不无限重试', async () => {
    let calls = 0;
    const runner = createBackupPlanRunner({
      listPlans: async () => [planOf({ nextRunAt: NOW - 1000 })],
      savePlan: async () => {},
      executePlan: async () => { calls += 1; return { ok: false, reason: 'boom' }; },
      isBusy: () => false,
      onState: () => {},
      now: () => NOW,
      setTimer: (fn) => { fn(); return 1; }, // 立即触发重试，避免测试等待
      clearTimer: () => {},
      visibility: () => 'visible',
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 1,
    });
    await runner.tick({ trigger: 'test' });
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(MAX_ATTEMPTS).toBe(3);
    runner.dispose();
  });

  it('isPlanDue 只认「启用且已到点」，未到点与停用都不跑', () => {
    expect(isPlanDue(planOf({ nextRunAt: NOW - 1 }), NOW)).toBe(true);
    expect(isPlanDue(planOf({ nextRunAt: NOW + 60_000 }), NOW)).toBe(false);
    expect(isPlanDue(planOf({ enabled: false, nextRunAt: NOW - 1 }), NOW)).toBe(false);
  });
});

describe('扩展自动更新 · 总开关关闭即停（审计缺口 4 / P0）', () => {
  it('关闭 extAutoToolsOn 时：不排表、不请求、清空状态', () => {
    const setTimer = vi.fn(() => 1);
    const fetchVersion = vi.fn(async () => ({ ok: true }));
    const scheduler = createAutoUpdateScheduler({
      loadSettings: () => ({
        extAutoToolsOn: false,
        gitAutoUpdateRules: { extA: { mode: 'auto', intervalSec: 60 } },
      }),
      fetchVersion,
      setTimer,
      clearTimer: () => {},
      now: () => NOW,
    });
    scheduler.start();
    const state = scheduler.getState();
    expect(state.enabled).toBe(false);
    expect(state.stopped).toBe(true);
    expect(state.timer).toBe(false);
    expect(state.rules).toEqual({}); // 状态被清空，不留幽灵条目
    expect(setTimer).not.toHaveBeenCalled();
    expect(fetchVersion).not.toHaveBeenCalled();
    scheduler.dispose?.();
  });

  it('打开总开关后才排表（默认不提供 fetchVersion 也不炸）', () => {
    const setTimer = vi.fn(() => 7);
    const scheduler = createAutoUpdateScheduler({
      loadSettings: () => ({
        extAutoToolsOn: true,
        gitAutoUpdateRules: { extA: { mode: 'notify', intervalSec: 60 } },
      }),
      setTimer,
      clearTimer: () => {},
      now: () => NOW,
    });
    scheduler.start();
    expect(scheduler.getState().enabled).toBe(true);
    expect(setTimer).toHaveBeenCalled();
    scheduler.dispose?.();
  });
});
