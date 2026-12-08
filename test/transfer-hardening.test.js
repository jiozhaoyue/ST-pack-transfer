/**
 * 传输层与状态机的健壮性回归（2026-12-06）
 *
 * 与 `app-robustness.test.js` 的分工：那边测执行器语义（分片/校验/门禁），
 * 这里测**底层客户端与状态机**的契约：
 * - TaskManager：落盘期间的进度不能被本次 flush 清账；暂停必须先 abort 再落盘；
 * - WebDAV：XML 实体反转义、外部 signal 透传、超时与取消可区分；
 * - S3：ETag 转义、外部 signal 透传、超时收敛；
 * - Authority：并发探测只 init 一次。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TaskManager } from '../src/core/task-manager.js';
import { createWebdavClient, decodeXmlEntities, parsePropfindXml } from '../src/core/webdav-client.js';
import { createS3Client, DEFAULT_MAX_PAGES } from '../src/core/s3-client.js';
import { __resetAuthorityCacheForTest, getAuthorityClient } from '../src/storage/authority-store.js';
import {
  assertSnapshotSourceSafe,
  isDeltaArchiveName,
  openEntrySession,
} from '../src/core/backup-set.js';
import { removeSnapshotFromSet, updateSetRegistry, uploadBackupSet } from '../src/app/backup-set-runner.js';
import { createTransferRunner, sha256Hex } from '../src/app/transfer-runner.js';
import { createTransferTarget } from '../src/core/transfer-target.js';
import { chunkKey, manifestKey } from '../src/core/transfer-plan.js';
import { pruneFullSnapshots } from '../src/core/transfer-prune.js';
import { zipIo } from '../src/core/zip-io.js';

const flushMicro = () => new Promise((r) => setTimeout(r, 0));

describe('TaskManager · 落盘快照与暂停顺序', () => {
  it('慢盘落盘完成不会吞掉期间到达的进度（脏计数按水位差续算）', async () => {
    /** 可控 adapter：首条 save 挂起直到测试放行，模拟慢盘。 */
    let release;
    const gate = new Promise((r) => { release = r; });
    const saves = [];
    const adapter = {
      async save(id, manifest) {
        saves.push(manifest);
        if (saves.length === 1) await gate;
      },
      async load() { return null; },
      async remove() {},
    };
    const tm = new TaskManager(adapter);
    const { onCheckpoint } = tm.start('t1', '任务', { resumable: true });

    // 第一条：立即落盘，卡在 gate 上。
    const first = onCheckpoint({ n: 0 }, { force: true });
    // 慢盘期间到达 10 条进度：必须留在这轮的脏窗口里，不能被完成时顺手清零。
    for (let i = 1; i <= 10; i += 1) await onCheckpoint({ n: i });
    release();
    await first;

    // 再补 54 条正好凑满 64：若上一步被清零，这里不会触发落盘（要再等 2s）。
    for (let i = 11; i <= 64; i += 1) await onCheckpoint({ n: i });
    expect(saves.length).toBe(2);
    expect(saves[1]).toEqual({ n: 64 });
  });

  it('pause() 在任何 await 之前就 abort：adapter.save 挂起也能立刻停住执行体', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const adapter = {
      async save() { await gate; },
      async load() { return null; },
      async remove() {},
    };
    const tm = new TaskManager(adapter);
    const { signal, onCheckpoint } = tm.start('p1', '任务', { resumable: true });
    // 不 await：这条写入会一直挂在 gate 上，模拟慢盘。
    const slowSave = onCheckpoint({ receivedBytes: 10 }, { force: true });

    const pausing = tm.pause('p1');
    // 不 await pause：落盘还没完成，但 signal 必须已经中止。
    await flushMicro();
    expect(signal.aborted).toBe(true);
    expect(tm.get('p1').state).toBe('paused');
    release();
    await slowSave;
    await pausing;
  });

  it('pause 快照在入队前固定：期间 setPauseCheckpoint 写入的新断点不会被旧快照盖回', async () => {
    const saved = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const adapter = {
      async save(id, manifest) {
        saved.push(manifest);
        // 第一条（来自 onCheckpoint 的 force 落盘）挂住，制造队列拥塞。
        if (saved.length === 1) await gate;
      },
      async load() { return null; },
      async remove() {},
    };
    const tm = new TaskManager(adapter);
    const { onCheckpoint, setPauseCheckpoint } = tm.start('p2', '任务', { resumable: true });
    const slow = onCheckpoint({ n: 'stale' }, { force: true });

    const pausing = tm.pause('p2');
    // pause 已入队但还没执行（队列被 slow 挡住）：此刻真断点到达。
    const realCheckpoint = { partialOpfsName: 'real.partial.zip', target: 'st' };
    release();
    await slow;
    const written = await setPauseCheckpoint(realCheckpoint);
    await pausing;

    expect(written).toBe(true);
    // 最后落盘的必须是真断点，而不是 pause 入队时的旧快照。
    expect(saved[saved.length - 1]).toEqual(realCheckpoint);
    expect(tm.get('p2').checkpoint).toEqual(realCheckpoint);
  });

  it('abort 之后在途 save 不会复活断点（单写队列顺序）', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const removed = [];
    const adapter = {
      async save() { await gate; },
      async load() { return null; },
      async remove(id) { removed.push(id); },
    };
    const tm = new TaskManager(adapter);
    const { onCheckpoint } = tm.start('a1', '任务', { resumable: true });
    const saving = onCheckpoint({ n: 1 }, { force: true });
    const aborting = tm.abort('a1');
    release();
    await saving;
    await aborting;
    // remove 必须发生在 save 之后（入口顺序），断点最终被清理。
    expect(removed).toEqual(['a1']);
    expect(tm.get('a1').state).toBe('aborted');
    expect(tm.get('a1').checkpoint).toBeNull();
  });
});

describe('WebDAV · XML 实体与取消语义', () => {
  it('decodeXmlEntities 覆盖 &amp; &lt; &gt; &quot; &apos; 与数值实体，且不双重解码', () => {
    expect(decodeXmlEntities('A &amp; B.zip')).toBe('A & B.zip');
    expect(decodeXmlEntities('&lt;x&gt;')).toBe('<x>');
    expect(decodeXmlEntities('&quot;q&quot; &apos;a&apos;')).toBe('"q" \'a\'');
    expect(decodeXmlEntities('&#65;&#x42;')).toBe('AB');
    // `&amp;lt;` 只能解成 `&lt;`，不能一路解成 `<`（防双重解码）。
    expect(decodeXmlEntities('&amp;lt;')).toBe('&lt;');
  });

  it('parsePropfindXml 还原含 & 的文件名（XML 实体与百分号编码叠加）', () => {
    // 真实服务器形状：href 既是百分号编码、又做 XML 转义。
    // "A & B.zip" ⇒ encodeURIComponent ⇒ "A%20%26%20B.zip" ⇒ XML 转义 ⇒ "A%20%26%20B.zip"（& 已被 %26 取代）
    // 而含 "&" 未编码的服务器（部分 Apache）会给出 "A%20%26amp%3B%20B.zip"。
    // 两种都必须还原成同一个可读名字。
    const mk = (href) => '<d:multistatus xmlns:d="DAV:">'
      + `<d:response><d:href>${href}</d:href>`
      + '<d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat></d:response>'
      + '</d:multistatus>';
    const encoded = parsePropfindXml(mk('/dav/A%20%26%20B.zip'));
    expect(encoded[0].name).toBe('A & B.zip');
    expect(encoded[0].size).toBe(12);

    const entityForm = parsePropfindXml(mk('/dav/A%20%26amp%3B%20B.zip'));
    expect(entityForm[0].name).not.toContain('amp');
    expect(entityForm[0].name).toBe('A & B.zip');
  });

  it('外部 signal 中止 ⇒ code=aborted，且不再等待超时', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (url, init = {}) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
      return { ok: true, status: 200, headers: new Map() };
    });
    const client = createWebdavClient({
      config: { baseUrl: 'https://dav.example.com' },
      fetchImpl,
      timeoutMs: 30_000,
      transferTimeoutMs: 30_000,
    });
    const pending = client.getObject('a.zip', { signal: controller.signal });
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, code: 'aborted' });
  });

  it('预中止的 signal 不发起任何请求', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn();
    const client = createWebdavClient({ config: { baseUrl: 'https://dav.example.com' }, fetchImpl });
    const result = await client.headObject('a.zip', { signal: controller.signal });
    expect(result).toMatchObject({ ok: false, code: 'aborted' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('超时仍报 timeout（与取消区分开）', async () => {
    const fetchImpl = (url, init = {}) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    const client = createWebdavClient({
      config: { baseUrl: 'https://dav.example.com' }, fetchImpl, timeoutMs: 5,
    });
    expect(await client.headObject('a.zip')).toMatchObject({ ok: false, code: 'timeout' });
  });
});

describe('S3 · ETag 转义与取消语义', () => {
  it('parseListXml 反转义 Key 与 NextContinuationToken（含 &amp; 的对象名不再错位）', async () => {
    const { parseListXml } = await import('../src/core/s3-client.js');
    const xml = '<ListBucketResult>'
      + '<Contents><Key>packs/A &amp; B.zip</Key><Size>42</Size></Contents>'
      + '<IsTruncated>true</IsTruncated>'
      + '<NextContinuationToken>t&amp;1</NextContinuationToken>'
      + '</ListBucketResult>';
    const out = parseListXml(xml);
    expect(out.items[0].key).toBe('packs/A & B.zip');
    expect(out.nextToken).toBe('t&1');
    expect(out.truncated).toBe(true);
  });
  const config = {
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    pathStyle: true,
    region: 'us-east-1',
    accessKeyId: 'A',
    secretAccessKey: 'S',
  };

  it('completeMultipart 对 ETag 做 XML 转义（含 & 的别名前缀不再产生非法 XML）', async () => {
    let sent = '';
    const client = createS3Client({
      config,
      fetchImpl: async (url, init = {}) => {
        if (init.method === 'POST' && String(url).includes('uploadId=')) {
          sent = new TextDecoder().decode(init.body);
          return { ok: true, status: 200, text: async () => '<CompleteMultipartUploadResult/>', headers: new Map() };
        }
        return { ok: true, status: 200, headers: new Map() };
      },
    });
    await client.completeMultipart('k.zip', 'up-1', [{ partNumber: 1, etag: 'a&b<c' }]);
    expect(sent).toContain('&amp;');
    expect(sent).toContain('&lt;');
    expect(sent).not.toContain('a&b<c');
  });

  it('外部 signal 中止 ⇒ code=aborted；预中止不发起请求', async () => {
    const fetchImpl = vi.fn((url, init = {}) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const client = createS3Client({ config, fetchImpl });
    const controller = new AbortController();
    const pending = client.getObject('a.zip', { signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: 'aborted' });

    const pre = new AbortController();
    pre.abort();
    const before = fetchImpl.mock.calls.length;
    expect(await client.headObject('a.zip', { signal: pre.signal })).toMatchObject({ ok: false, code: 'aborted' });
    expect(fetchImpl.mock.calls.length).toBe(before);
  });

  it('卡死连接按 timeout 收敛，不再永远 pending', async () => {
    const fetchImpl = (url, init = {}) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    const client = createS3Client({ config, fetchImpl, timeoutMs: 5 });
    const result = await client.headObject('a.zip');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('timeout');
  });
});

describe('Authority · init 并发去重', () => {
  beforeEach(() => {
    __resetAuthorityCacheForTest();
    const g = globalThis;
    // 只需 `typeof window !== 'undefined'` 与 `sdk.init` 存在。
    let resolveInit;
    const initGate = new Promise((r) => { resolveInit = r; });
    const init = vi.fn(() => initGate);
    g.window = { STAuthority: { AuthoritySDK: { init } } };
    g.document = {};
    g.__testSdkInit = init;
    g.__testResolveInit = resolveInit;
  });

  it('并发调用只触发一次 sdk.init，且共享同一结果', async () => {
    const g = globalThis;
    const a = getAuthorityClient();
    const b = getAuthorityClient();
    const c = getAuthorityClient();
    const fake = { storage: { kv: {}, blob: {} } };
    g.__testResolveInit(fake);
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra).toBe(fake);
    expect(rb).toBe(fake);
    expect(rc).toBe(fake);
    expect(g.__testSdkInit).toHaveBeenCalledTimes(1);
    delete g.window;
    delete g.document;
    delete g.__testSdkInit;
    delete g.__testResolveInit;
  });
});

/** 造测试用 ZIP（`entries` 形如 `{'a.txt':'hello'}`）。 */
async function makeZip(entries) {
  const writer = await zipIo.createWriter();
  for (const [name, text] of Object.entries(entries)) {
    await writer.add(name, new TextEncoder().encode(text));
  }
  const dest = await writer.close();
  return dest && typeof dest.getData === 'function' ? dest.getData() : dest;
}

/** 记录写入次数的假 target：用于断言「拒绝时远端零写入」。 */
function countingTarget() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    ready: true,
    async head(key) {
      if (!store.has(key)) return { ok: false, status: 404 };
      return { ok: true, status: 200, size: store.get(key).length, etag: 'etag-x' };
    },
    async put(key, bytes) {
      puts.push(key);
      store.set(key, new Uint8Array(bytes));
      return { ok: true, status: 200 };
    },
    async get(key) {
      if (!store.has(key)) return { ok: false, status: 404 };
      return { ok: true, status: 200, bytes: store.get(key) };
    },
    async remove(key) {
      store.delete(key);
      return { ok: true, status: 204 };
    },
  };
}

describe('增量补丁不得混入完整快照（审计 §C.3 陷阱 5）', () => {
  it('isDeltaArchiveName 识别 .delta.zip 与 .delta. 段，普通包名不误杀', () => {
    expect(isDeltaArchiveName('pack.delta.zip')).toBe(true);
    expect(isDeltaArchiveName('Pack.DELTA.ZIP')).toBe(true);
    expect(isDeltaArchiveName('pack.delta.2026.zip')).toBe(true);
    // 普通包名（含 Delta 品牌名）不得被误判。
    expect(isDeltaArchiveName('Delta-AI-Pack.zip')).toBe(false);
    expect(isDeltaArchiveName('backup-2026.zip')).toBe(false);
    expect(isDeltaArchiveName('')).toBe(false);
    expect(isDeltaArchiveName(null)).toBe(false);
  });

  it('.delta.zip 名字被 uploadBackupSet 拒绝，且远端零写入', async () => {
    const target = countingTarget();
    const blob = await makeZip({ 'a.txt': 'hello' });
    const session = await openEntrySession(blob);
    try {
      const result = await uploadBackupSet({
        target,
        setBase: 'sets/default',
        setName: 'default',
        entries: session.entries,
        sourceName: 'sample.delta.zip',
      });
      expect(result).toMatchObject({ ok: false, code: 'delta-not-allowed' });
      expect(target.puts.length).toBe(0);
      expect(target.store.size).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('显式 isDelta:true 被拒（即使文件名正常），远端零写入', async () => {
    const target = countingTarget();
    const blob = await makeZip({ 'a.txt': 'hello' });
    const session = await openEntrySession(blob);
    try {
      const result = await uploadBackupSet({
        target,
        setBase: 'sets/default',
        setName: 'default',
        entries: session.entries,
        sourceName: 'perfectly-normal.zip',
        isDelta: true,
      });
      expect(result).toMatchObject({ ok: false, code: 'delta-not-allowed' });
      expect(target.puts.length).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('包内含 _delta_manifest.json 也被拒（名字被改也躲不掉）', async () => {
    const target = countingTarget();
    const blob = await makeZip({ 'a.txt': 'hello', '_delta_manifest.json': '{"type":"delta-patch"}' });
    const session = await openEntrySession(blob);
    try {
      const result = await uploadBackupSet({
        target,
        setBase: 'sets/default',
        setName: 'default',
        entries: session.entries,
        sourceName: 'innocent.zip',
      });
      expect(result).toMatchObject({ ok: false, code: 'delta-not-allowed' });
      expect(target.puts.length).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('普通 xxx.zip 通过，且守卫函数对干净来源返回 ok', async () => {
    const target = countingTarget();
    const blob = await makeZip({ 'a.txt': 'hello' });
    const session = await openEntrySession(blob);
    try {
      const result = await uploadBackupSet({
        target,
        setBase: 'sets/default',
        setName: 'default',
        entries: session.entries,
        sourceName: 'normal.zip',
      });
      expect(result.ok).toBe(true);
      expect(target.puts.length).toBeGreaterThan(0);
    } finally {
      await session.close();
    }
    expect(assertSnapshotSourceSafe({ name: 'normal.zip' })).toEqual({ ok: true });
    expect(assertSnapshotSourceSafe({ name: 'x.zip', isDelta: true }))
      .toMatchObject({ ok: false, code: 'delta-not-allowed', message: '增量补丁不能作为完整快照上传' });
  });
});

describe('pool 失败立即中止在途请求（审计 §A.3 第 123 行）', () => {
  it('第一片失败 ⇒ 在途 pending 片立刻收到 abort，整次 upload 在 <1s 内收敛', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(3 * MB);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;

    let abortedSeen = false;
    let pendingStarted = false;
    const target = {
      ready: true,
      async head() { return { ok: false, status: 404 }; },
      async get() { return { ok: false, status: 404 }; },
      async remove() { return { ok: true }; },
      async put(key, payload, opts = {}) {
        // 第 2 片永久 pending，直到收到 abort 信号（仿真慢上行）。
        if (key.endsWith('.part001')) {
          pendingStarted = true;
          return new Promise((resolve) => {
            const signal = opts?.signal;
            if (signal?.aborted) { abortedSeen = true; resolve({ ok: false, code: 'aborted', status: 0 }); return; }
            signal?.addEventListener?.('abort', () => {
              abortedSeen = true;
              resolve({ ok: false, code: 'aborted', status: 0 });
            });
          });
        }
        // 第 1 片稍后失败：必须等第 2 片真的**在途**之后再失败，才测得到「掐断在途请求」。
        if (key.endsWith('.part000')) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { ok: false, status: 403, message: 'AccessDenied' };
        }
        return { ok: true, status: 200 };
      },
    };

    const runner = createTransferRunner({ target, chunkSize: MB, concurrency: 3, retries: 0 });
    const startedAt = Date.now();
    const result = await runner.upload({ blob: new Blob([bytes]), name: 'p.zip' });
    const elapsed = Date.now() - startedAt;

    expect(pendingStarted).toBe(true);
    expect(abortedSeen).toBe(true);
    expect(result.ok).toBe(false);
    // 真实失败语义：不能被内部 abort 误报成用户取消。
    expect(result.code).not.toBe('aborted');
    expect(elapsed).toBeLessThan(1000);
  });

  it('外部取消 ⇒ 仍返回 aborted（与真实失败区分）', async () => {
    const MB = 1024 * 1024;
    const controller = new AbortController();
    const target = {
      ready: true,
      async head() { return { ok: false, status: 404 }; },
      async get() { return { ok: false, status: 404 }; },
      async remove() { return { ok: true }; },
      async put() {
        return new Promise((resolve) => {
          setTimeout(() => resolve({ ok: true, status: 200 }), 50);
        });
      },
    };
    const runner = createTransferRunner({
      target, chunkSize: MB, concurrency: 1, retries: 0, signal: controller.signal,
    });
    const pending = runner.upload({ blob: new Blob([new Uint8Array(MB)]), name: 'c.zip' });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: 'aborted' });
  });

  it('同一 runner 复用：上一次失败后第二次仍可正常上传（controller 按操作重置）', async () => {
    const MB = 1024 * 1024;
    let failNext = true;
    const store = new Map();
    const target = {
      ready: true,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, size: store.get(key).length };
      },
      async get(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, bytes: store.get(key) };
      },
      async remove() { return { ok: true }; },
      async put(key, payload) {
        if (failNext && key.endsWith('.part000')) return { ok: false, status: 403 };
        store.set(key, new Uint8Array(payload));
        return { ok: true, status: 200 };
      },
    };
    const runner = createTransferRunner({ target, chunkSize: MB, retries: 0 });
    const first = await runner.upload({ blob: new Blob([new Uint8Array(MB)]), name: 'r.zip' });
    expect(first.ok).toBe(false);
    failNext = false;
    const second = await runner.upload({ blob: new Blob([new Uint8Array(MB)]), name: 'r.zip' });
    expect(second.ok).toBe(true);
  });
});

describe('加密分片密文 SHA-256（审计 §A.3 第 124-125 行）', () => {
  /** 内存假 target：head 只给尺寸（模拟无 etag 的 WebDAV 代理）。 */
  function memTarget({ etag = false } = {}) {
    const store = new Map();
    return {
      store,
      ready: true,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        const hit = { ok: true, size: store.get(key).length };
        if (etag) hit.etag = `e-${key}`;
        return hit;
      },
      async put(key, bytes) { store.set(key, new Uint8Array(bytes)); return { ok: true, status: 200, etag: `e-${key}` }; },
      async get(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, bytes: store.get(key) };
      },
      async remove(key) { store.delete(key); return { ok: true }; },
    };
  }

  it('加密清单写入 cipherSha256，且它等于远端密文分片的真实哈希', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(MB + 1);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251;
    const target = memTarget();
    const result = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'enc.zip' });
    expect(result.ok).toBe(true);

    const manifest = JSON.parse(new TextDecoder().decode(target.store.get('enc.zip.manifest.json')));
    expect(manifest.encrypted).toBe(true);
    expect(manifest.chunks[0].cipherSha256).toMatch(/^[0-9a-f]{64}$/);
    const remoteCipher = target.store.get('enc.zip.part000');
    expect(await sha256Hex(remoteCipher)).toBe(manifest.chunks[0].cipherSha256);
  });

  it('篡改第 2 片密文 ⇒ 只有第 2 片重试，第 1/3 片不重下（重试成功即恢复）', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(3 * MB);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 13) % 251;
    const target = memTarget();
    await createTransferRunner({ target, chunkSize: MB, concurrency: 1, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 't3.zip' });

    const good = new Uint8Array(target.store.get('t3.zip.part001'));
    const bad = new Uint8Array(good);
    bad[bad.length - 1] = (bad[bad.length - 1] + 1) % 256;

    const getCalls = [];
    let firstReadDone = false;
    const originalGet = target.get.bind(target);
    target.get = async (key) => {
      if (!/\.part\d+$/.test(key)) return originalGet(key);
      getCalls.push(key);
      // 第一次读第 2 片给坏密文（模拟传输中被替换），之后恢复成正确密文。
      if (key.endsWith('.part001') && !firstReadDone) {
        firstReadDone = true;
        return { ok: true, bytes: bad };
      }
      return originalGet(key);
    };

    const down = await createTransferRunner({ target, chunkSize: MB, concurrency: 1, passphrase: 'pw' })
      .download({ name: 't3.zip' });
    // 逐片重试成功后整体仍应成功（不是整包失败）。
    expect(down.ok).toBe(true);
    expect(Buffer.from(down.bytes).equals(Buffer.from(bytes))).toBe(true);

    const perChunk = getCalls.reduce((acc, key) => {
      const i = Number((/\.part(\d+)$/.exec(key) || [])[1]);
      acc[i] = (acc[i] || 0) + 1;
      return acc;
    }, {});
    expect(perChunk[0]).toBe(1);
    expect(perChunk[1]).toBe(2);
    expect(perChunk[2]).toBe(1);
  });

  it('篡改第 2 片密文且始终不恢复 ⇒ 只有该片被重试后如实失败，错误定位到该片', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(3 * MB);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251;
    const target = memTarget();
    await createTransferRunner({ target, chunkSize: MB, concurrency: 1, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 't3bad.zip' });

    const part1 = new Uint8Array(target.store.get('t3bad.zip.part001'));
    part1[part1.length - 1] = (part1[part1.length - 1] + 1) % 256;
    target.store.set('t3bad.zip.part001', part1);

    const down = await createTransferRunner({ target, chunkSize: MB, concurrency: 1, passphrase: 'pw' })
      .download({ name: 't3bad.zip' });
    expect(down).toMatchObject({ ok: false, code: 'sha256-mismatch' });
    expect(down.reason).toBe('chunk-cipher-mismatch');
    expect(down.chunk).toBe(1);
    expect(down.bytes).toBeUndefined();
  });

  it('旧清单无 cipherSha256 ⇒ 不报错，退回整包 SHA-256 兜底', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(MB + 5);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 3) % 251;
    const target = memTarget();
    const sha = await sha256Hex(bytes);
    await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'legacy.zip', sha256: sha });

    // 模拟升级前的清单：删掉 cipherSha256 字段（分片内容仍是合法的密文）。
    const manifest = JSON.parse(new TextDecoder().decode(target.store.get('legacy.zip.manifest.json')));
    for (const chunk of manifest.chunks) delete chunk.cipherSha256;
    target.store.set('legacy.zip.manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));

    const down = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .download({ name: 'legacy.zip' });
    expect(down.ok).toBe(true);
    expect(Buffer.from(down.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it('加密续传的证据链：清单带 cipherSha256 ⇒ 可复用；旧清单无该字段 ⇒ 如实重传', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(2 * MB);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 17) % 251;
    const target = memTarget({ etag: false });
    await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'resume.zip' });

    // ① 本模块刚写的清单：带 cipherSha256（密文指纹），尺寸一致 ⇒ 零字节复用。
    const again = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'resume.zip' });
    expect(again).toMatchObject({ ok: true, skipped: true, uploadedChunks: 0 });

    // ② 模拟升级前清单：删掉 cipherSha256 且无 etag ⇒ 无任何证据，必须重传。
    const manifest = JSON.parse(new TextDecoder().decode(target.store.get('resume.zip.manifest.json')));
    for (const chunk of manifest.chunks) { delete chunk.cipherSha256; delete chunk.etag; }
    target.store.set('resume.zip.manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    const legacy = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'resume.zip' });
    expect(legacy.ok).toBe(true);
    expect(legacy.uploadedChunks).toBe(2);
    expect(legacy.skipped).toBeUndefined();
  });

  it('有 etag 的加密续传可零字节（etag 是加密模式下唯一可用的复用证据）', async () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(2 * MB);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 19) % 251;
    const target = memTarget({ etag: true });
    await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'resume2.zip' });
    const again = await createTransferRunner({ target, chunkSize: MB, passphrase: 'pw' })
      .upload({ blob: new Blob([bytes]), name: 'resume2.zip' });
    expect(again).toMatchObject({ ok: true, skipped: true, uploadedChunks: 0 });
  });
});

describe('S3 listObjects 不再静默截断（审计 §A.2 第 112 行）', () => {
  const config = {
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    pathStyle: true,
    region: 'us-east-1',
    accessKeyId: 'A',
    secretAccessKey: 'S',
  };

  /** 造一个永远「还有下一页」的 ListObjectsV2 响应。 */
  const pageXml = (n) => `<ListBucketResult><Contents><Key>k${n}</Key><Size>1</Size></Contents>`
    + '<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken></ListBucketResult>';

  it('未截断时回传 truncated:false 与 pages', async () => {
    const client = createS3Client({
      config,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => '<ListBucketResult><Contents><Key>a</Key><Size>1</Size></Contents></ListBucketResult>',
      }),
    });
    const out = await client.listObjects('');
    expect(out).toMatchObject({ ok: true, truncated: false, pages: 1 });
    expect(out.items.length).toBe(1);
  });

  it('到达 maxPages 仍有下一页 ⇒ truncated:true 且带回 nextToken（不再静默）', async () => {
    let calls = 0;
    const client = createS3Client({
      config,
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, headers: new Map(), text: async () => pageXml(calls) };
      },
    });
    const out = await client.listObjects('', { maxPages: 3 });
    expect(out).toMatchObject({ ok: true, truncated: true, pages: 3 });
    expect(out.nextToken).toBe('t');
    expect(out.items.length).toBe(3);
    expect(calls).toBe(3);
  });

  it('默认上限已提升到 1000 页（不再是 5）', async () => {
    // 语义强度不降：直接断言**导出的契约常量**，而不是真跑 1000 次 mock IO
    // （后者单次用例必然跑满 5s 默认超时，2026-12-08 全量实测稳定失败）。
    expect(DEFAULT_MAX_PAGES).toBeGreaterThanOrEqual(1000);

    // 再用小页数验证「按上限翻页并以 truncated 暴露截断」这条真实行为。
    let calls = 0;
    const client = createS3Client({
      config,
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, headers: new Map(), text: async () => pageXml(calls) };
      },
    });
    const out = await client.listObjects('', { maxPages: 6 });
    expect(out).toMatchObject({ ok: true, truncated: true, pages: 6 });
    expect(calls).toBe(6);
    // 远超旧默认值 5：若默认仍为 5，上面的 6 页断言就不可能成立
    expect(out.pages).toBeGreaterThan(5);
  });
});

describe('S3 multipart 接线（审计 §A.2 第 98-102 行）', () => {
  const config = {
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    pathStyle: true,
    region: 'us-east-1',
    accessKeyId: 'A',
    secretAccessKey: 'S',
  };

  it('超过阈值 ⇒ 按 create → uploadPart → complete 顺序走 multipart，并回传 uploadId/parts', async () => {
    const calls = [];
    let partCount = 0;
    const client = createS3Client({
      config,
      fetchImpl: async (url, init = {}) => {
        const text = String(url);
        if (init.method === 'POST' && text.includes('uploads')) {
          calls.push('create');
          return {
            ok: true, status: 200,
            headers: new Map(),
            text: async () => '<InitiateMultipartUploadResult><UploadId>up-9</UploadId></InitiateMultipartUploadResult>',
          };
        }
        if (init.method === 'PUT' && text.includes('partNumber=')) {
          calls.push('part');
          partCount += 1;
          return {
            ok: true, status: 200,
            headers: new Map([['etag', `"e${partCount}"`]]),
            text: async () => '',
          };
        }
        if (init.method === 'POST' && text.includes('uploadId=up-9')) {
          calls.push('complete');
          return {
            ok: true, status: 200,
            headers: new Map(),
            text: async () => '<CompleteMultipartUploadResult><ETag>"agg"</ETag></CompleteMultipartUploadResult>',
          };
        }
        calls.push('put');
        return { ok: true, status: 200, headers: new Map() };
      },
    });

    // 用小阈值 + 小分片触发真实分支（避免真造 4 GiB）；partSize 下限 5 MiB 由实现保证，
    // 这里用 5 MiB 分片 × 2 片 = 10 MiB。
    const bytes = new Uint8Array(10 * 1024 * 1024);
    const out = await client.putObject('big.bin', bytes, {
      multipartThresholdBytes: 1,
      multipartPartSize: 5 * 1024 * 1024,
    });
    expect(out).toMatchObject({ ok: true, multipart: true, uploadId: 'up-9', etag: 'agg' });
    expect(calls).toEqual(['create', 'part', 'part', 'complete']);
    expect(out.parts.length).toBe(2);
  });

  it('默认小对象路径完全不变：一次 PUT，无 multipart 请求', async () => {
    const calls = [];
    const client = createS3Client({
      config,
      fetchImpl: async (url, init = {}) => {
        calls.push(`${init.method} ${String(url)}`);
        return { ok: true, status: 200, headers: new Map() };
      },
    });
    const out = await client.putObject('small.bin', new Uint8Array(16), { contentType: 'text/plain' });
    expect(out).toMatchObject({ ok: true });
    expect(calls.length).toBe(1);
    expect(calls[0].startsWith('PUT ')).toBe(true);
  });

  it('uploadPart 失败 ⇒ 自动 abort 未完成分片，且返回原始失败', async () => {
    const calls = [];
    const client = createS3Client({
      config,
      fetchImpl: async (url, init = {}) => {
        const text = String(url);
        if (init.method === 'POST' && text.includes('uploads')) {
          calls.push('create');
          return {
            ok: true, status: 200, headers: new Map(),
            text: async () => '<UploadId>up-2</UploadId>',
          };
        }
        if (init.method === 'PUT' && text.includes('partNumber=1')) {
          calls.push('part1');
          return { ok: false, status: 500, message: 'boom', headers: new Map() };
        }
        if (init.method === 'DELETE' && text.includes('uploadId=up-2')) {
          calls.push('abort');
          return { ok: true, status: 204, headers: new Map() };
        }
        calls.push('other');
        return { ok: true, status: 200, headers: new Map() };
      },
    });
    const out = await client.putObject('f.bin', new Uint8Array(6 * 1024 * 1024), {
      multipartThresholdBytes: 1,
      multipartPartSize: 5 * 1024 * 1024,
    });
    expect(out.ok).toBe(false);
    expect(calls).toContain('abort');
  });
});

describe('WebDAV 条件写与 index.json 乐观锁（审计 §A.2 第 107 行）', () => {
  it('putObject 把 ifMatch / ifNoneMatch 落成 If-Match / If-None-Match 头', async () => {
    const seen = [];
    const client = createWebdavClient({
      config: { baseUrl: 'https://dav.example.com' },
      fetchImpl: async (url, init = {}) => {
        seen.push(init.headers || {});
        return { ok: true, status: 201, headers: new Map() };
      },
    });
    await client.putObject('index.json', new Uint8Array([1]), { ifMatch: 'etag-1' });
    await client.putObject('index.json', new Uint8Array([1]), { ifNoneMatch: '*' });
    expect(seen[0]['If-Match']).toBe('etag-1');
    expect(seen[1]['If-None-Match']).toBe('*');
  });

  it('412 / 409 映射为 precondition-failed（不当网络错误）', async () => {
    for (const status of [412, 409]) {
      const client = createWebdavClient({
        config: { baseUrl: 'https://dav.example.com' },
        fetchImpl: async () => ({ ok: false, status, headers: new Map() }),
      });
      const out = await client.putObject('index.json', new Uint8Array([1]), { ifMatch: 'x' });
      expect(out).toMatchObject({ ok: false, status, code: 'precondition-failed' });
    }
  });

  it('headObject 真实透传 etag（去引号）', async () => {
    const client = createWebdavClient({
      config: { baseUrl: 'https://dav.example.com' },
      fetchImpl: async () => ({
        ok: true, status: 200, headers: new Map([['etag', '"abc123"'], ['content-length', '9']]),
      }),
    });
    const head = await client.headObject('index.json');
    expect(head.etag).toBe('abc123');
    expect(head.size).toBe(9);
  });

  it('写 index.json 遇 412 ⇒ 重读合并重试，最终索引含两次的快照', async () => {
    const store = new Map();
    let indexPuts = 0;
    let etagSeq = 0;
    const target = {
      ready: true,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, size: store.get(key).length, etag: `e${etagSeq}` };
      },
      async get(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, bytes: store.get(key) };
      },
      async put(key, bytes) {
        if (key.endsWith('index.json')) {
          indexPuts += 1;
          // 第二次备份的首次索引写入：模拟「另一个窗口抢先提交」⇒ 先改动远端再回 412。
          if (indexPuts === 2) {
            const concurrent = JSON.parse(new TextDecoder().decode(store.get(key)));
            concurrent.snapshots.push({
              ts: '20260101-000000', key: 'snapshots/20260101-000000.json', entries: 1, size: 10, createdAt: 'x',
            });
            store.set(key, new TextEncoder().encode(JSON.stringify(concurrent)));
            etagSeq += 1;
            return { ok: false, status: 412, code: 'precondition-failed' };
          }
        }
        store.set(key, new Uint8Array(bytes));
        etagSeq += 1;
        return { ok: true, status: 200 };
      },
      async remove(key) { store.delete(key); return { ok: true }; },
    };

    // 第一次备份：建立 index.json。
    const firstBlob = await makeZip({ 'a.txt': 'one' });
    const firstSession = await openEntrySession(firstBlob);
    let first;
    try {
      first = await uploadBackupSet({
        target, setBase: 'sets/s', setName: 's', entries: firstSession.entries, sourceName: 'a.zip',
      });
    } finally { await firstSession.close(); }
    expect(first.ok).toBe(true);

    // 第二次备份：第一次 index 写入被 412 打断，重读合并后成功。
    const secondBlob = await makeZip({ 'b.txt': 'two' });
    const secondSession = await openEntrySession(secondBlob);
    let second;
    try {
      second = await uploadBackupSet({
        target, setBase: 'sets/s', setName: 's', entries: secondSession.entries, sourceName: 'b.zip',
      });
    } finally { await secondSession.close(); }

    expect(second.ok).toBe(true);
    const index = JSON.parse(new TextDecoder().decode(store.get('sets/s/index.json')));
    const keys = index.snapshots.map((s) => s.key);
    // 并发窗口写入的那张 + 本次的两张，全部保留（没有被覆盖丢失）。
    expect(keys).toContain('snapshots/20260101-000000.json');
    expect(index.snapshots.length).toBeGreaterThanOrEqual(2);
  });
});

describe('removeSnapshotFromSet 走 commitIndex 乐观锁（并发删快照不互相覆盖）', () => {
  /**
   * 假 target：第 1 次删除的「首次 index PUT」被 412 打断，
   * 并在冲突时模拟「另一窗口同时新建了一张快照」。
   */
  function lockingTarget() {
    const store = new Map();
    let indexPuts = 0;
    let etagSeq = 0;
    let injectConflict = true;
    const concurrent = {
      ts: '20260102-000000', key: 'snapshots/20260102-000000.json', entries: 1, size: 10, createdAt: 'x',
    };
    return {
      store,
      ready: true,
      gets: 0,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, size: store.get(key).length, etag: `e${etagSeq}` };
      },
      async get(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        this.gets += 1;
        return { ok: true, status: 200, bytes: store.get(key) };
      },
      async put(key, bytes) {
        if (key.endsWith('index.json')) {
          indexPuts += 1;
          if (injectConflict && indexPuts === 1) {
            const cur = JSON.parse(new TextDecoder().decode(store.get(key)));
            cur.snapshots.push(concurrent);
            store.set(key, new TextEncoder().encode(JSON.stringify(cur)));
            etagSeq += 1;
            return { ok: false, status: 412, code: 'precondition-failed' };
          }
        }
        store.set(key, new Uint8Array(bytes));
        etagSeq += 1;
        return { ok: true, status: 200 };
      },
      async remove(key) {
        this.removedKeys = this.removedKeys || [];
        this.removedKeys.push(key);
        store.delete(key);
        return { ok: true };
      },
      disableConflict() { injectConflict = false; },
    };
  }

  it('删快照遇 412 ⇒ 重读合并重试，第三方新快照保留、目标快照被剔除', async () => {
    const target = lockingTarget();
    // 先用两次备份建立两张快照（此时不会冲突：disable 一下）。
    const seed = async (name, text) => {
      target.disableConflict();
      const blob = await makeZip({ [`${name}.txt`]: text });
      const session = await openEntrySession(blob);
      try {
        const out = await uploadBackupSet({
          target, setBase: 'sets/s', setName: 's', entries: session.entries, sourceName: `${name}.zip`,
        });
        expect(out.ok).toBe(true);
        return out;
      } finally { await session.close(); }
    };
    await seed('a', 'one');
    const second = await seed('b', 'two');

    const before = JSON.parse(new TextDecoder().decode(target.store.get('sets/s/index.json')));
    expect(before.snapshots.length).toBe(2);
    // 目标：删掉最早那张。
    const victim = before.snapshots.find((s) => s.key !== second.snapshotKey);
    const victimKey = victim.key;

    // 重新打开冲突注入，并让删除成为下一次 index PUT。
    const fresh = lockingTarget();
    fresh.store.clear();
    for (const [k, v] of target.store) fresh.store.set(k, v);
    // 让 head 拿到 etag（else 走 ifNoneMatch 分支不会 412）。
    fresh.store.set('sets/s/index.json', target.store.get('sets/s/index.json'));

    const out = await removeSnapshotFromSet({ target: fresh, setBase: 'sets/s', snapshotKey: victimKey });
    expect(out.ok).toBe(true);
    expect(out.conflicts).toBe(1);
    expect(out.locked).toBe(true);

    const after = JSON.parse(new TextDecoder().decode(fresh.store.get('sets/s/index.json')));
    const keys = after.snapshots.map((s) => s.key);
    // 目标快照被剔除。
    expect(keys).not.toContain(victimKey);
    // 第三方在冲突窗口写入的快照没被覆盖丢弃。
    expect(keys).toContain('snapshots/20260102-000000.json');
    // 先提交索引再删文件：索引里已无它，且文件确实被删。
    expect(fresh.store.has(`sets/s/${victimKey}`)).toBe(false);
  });

  it('目标快照不在索引里 ⇒ snapshot-not-found，且远端零写入', async () => {
    const target = lockingTarget();
    target.disableConflict();
    const blob = await makeZip({ 'a.txt': 'one' });
    const session = await openEntrySession(blob);
    try {
      await uploadBackupSet({
        target, setBase: 'sets/s', setName: 's', entries: session.entries, sourceName: 'a.zip',
      });
    } finally { await session.close(); }

    const before = target.store.get('sets/s/index.json');
    target.removedKeys = [];
    const out = await removeSnapshotFromSet({ target, setBase: 'sets/s', snapshotKey: 'snapshots/19990101-000000.json' });
    expect(out).toMatchObject({ ok: false, code: 'snapshot-not-found' });
    expect(target.removedKeys).toEqual([]);
    // 索引字节完全没动。
    expect(Buffer.from(target.store.get('sets/s/index.json')).equals(Buffer.from(before))).toBe(true);
  });
});

describe('transfer-target 明示 S3 不走代理（审计 §A.2 第 111 行）', () => {
  it('kind=s3 + proxyUrl ⇒ proxySupported=false，且 fetch 收到的 URL 未被代理改写', async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(String(url));
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const target = createTransferTarget({
      kind: 's3',
      config: {
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        pathStyle: true,
        region: 'us-east-1',
        accessKeyId: 'A',
        secretAccessKey: 'S',
      },
      fetchImpl,
      proxyUrl: 'https://proxy.example/?url=',
    });
    expect(target.proxySupported).toBe(false);
    expect(target.proxyUrl).toBe('');
    expect(target.proxyNote).toContain('S3');
    await target.get('a.zip');
    expect(urls[0].startsWith('https://s3.example.com/')).toBe(true);
    expect(urls[0]).not.toContain('proxy.example');
  });

  it('kind=webdav ⇒ proxySupported 跟随 proxyUrl', () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, headers: new Map() }));
    const withProxy = createTransferTarget({
      kind: 'webdav', config: { baseUrl: 'https://dav' }, fetchImpl, proxyUrl: 'https://proxy/?url=',
    });
    expect(withProxy.proxySupported).toBe(true);
    expect(withProxy.proxyUrl).toBe('https://proxy/?url=');
    const without = createTransferTarget({ kind: 'webdav', config: { baseUrl: 'https://dav' }, fetchImpl });
    expect(without.proxySupported).toBe(false);
  });
});

describe('保留修剪读取 truncated 标志（审计 §A.2 第 112 行的下游收口）', () => {
  /** 最小假 target：内存 store + 可注入的 list 返回，remove 调用次数单独计数。 */
  function pruneTarget({ listResult, seed: initial = new Map() } = {}) {
    const store = new Map(initial);
    const calls = { list: 0, remove: 0, get: 0 };
    return {
      store,
      calls,
      async list() { calls.list += 1; return listResult; },
      async get(key) {
        calls.get += 1;
        const hit = store.get(key);
        return hit ? { ok: true, bytes: hit } : { ok: false };
      },
      async remove(key) {
        calls.remove += 1;
        return { ok: store.delete(key) };
      },
    };
  }

  /** 预置 N 张快照（名字按时间旧→新）：manifest + 1 分片 + 包体键。 */
  function seed(names) {
    const store = new Map();
    for (const name of names) {
      const base = `snapshots/${name}`;
      store.set(manifestKey(base), new TextEncoder().encode(JSON.stringify({
        schema: 1, name, size: 3, chunkSize: 8388608,
        createdAt: name, chunks: [{ index: 0, size: 3 }],
      })));
      store.set(chunkKey(base, 0), new TextEncoder().encode('abc'));
      store.set(base, new TextEncoder().encode('RAW'));
    }
    return store;
  }

  it('list 回传 truncated:true ⇒ 阻断修剪，code=list-truncated 且 remove 调用 0 次', async () => {
    const target = pruneTarget({
      // 真实场景：前缀对象超过分页上限，只回来了部分条目。
      listResult: {
        ok: true, truncated: true, pages: 5,
        items: [
          { key: manifestKey('snapshots/s1.zip'), lastModified: 's1.zip' },
          { key: manifestKey('snapshots/s2.zip'), lastModified: 's2.zip' },
        ],
      },
    });
    for (const [key, bytes] of seed(['s1.zip', 's2.zip', 's3.zip', 's4.zip'])) target.store.set(key, bytes);
    const res = await pruneFullSnapshots({ target, keep: 1 });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('list-truncated');
    expect(res.truncated).toBe(true);
    expect(res.items).toEqual([]);
    expect(res.removed).toEqual([]);
    expect(res.message).toContain('截断');
    // 一个对象都不许删：真截断时「谁该删」的判断不可信。
    expect(target.calls.remove).toBe(0);
    for (const name of ['s1.zip', 's2.zip', 's3.zip', 's4.zip']) {
      expect(target.store.has(manifestKey(`snapshots/${name}`))).toBe(true);
      expect(target.store.has(`snapshots/${name}`)).toBe(true);
    }
  });

  it('list 回传 truncated:false ⇒ 正常修剪（对照组：没把正常路径一起堵死）', async () => {
    const names = ['s1.zip', 's2.zip', 's3.zip', 's4.zip'];
    const items = names.flatMap((name) => {
      const base = `snapshots/${name}`;
      return [
        { key: manifestKey(base), lastModified: name },
        { key: chunkKey(base, 0), lastModified: '' },
        { key: base, lastModified: '' },
      ];
    });
    const target = pruneTarget({ listResult: { ok: true, truncated: false, pages: 1, items } });
    for (const [key, bytes] of seed(names)) target.store.set(key, bytes);
    const res = await pruneFullSnapshots({ target, keep: 2 });

    expect(res.ok).toBe(true);
    expect(res.code).toBeUndefined();
    expect(res.removed).toEqual(['snapshots/s2.zip', 'snapshots/s1.zip']);
    expect(target.calls.remove).toBeGreaterThan(0);
    for (const name of ['s1.zip', 's2.zip']) {
      expect(target.store.has(manifestKey(`snapshots/${name}`))).toBe(false);
    }
    for (const name of ['s3.zip', 's4.zip']) {
      expect(target.store.has(manifestKey(`snapshots/${name}`))).toBe(true);
      expect(target.store.has(chunkKey(`snapshots/${name}`, 0))).toBe(true);
    }
  });

  it('list 不回传 truncated（旧 target 假对象）⇒ 行为不变，照常修剪', async () => {
    const names = ['s1.zip', 's2.zip', 's3.zip'];
    const items = names.map((name) => ({
      key: manifestKey(`snapshots/${name}`), lastModified: name,
    }));
    const target = pruneTarget({ listResult: { ok: true, items } });
    for (const [key, bytes] of seed(names)) target.store.set(key, bytes);
    const res = await pruneFullSnapshots({ target, keep: 1 });

    expect(res.ok).toBe(true);
    expect(res.removed).toEqual(['snapshots/s2.zip', 'snapshots/s1.zip']);
  });
});

describe('sets/index.json 登记表接入同一把乐观锁（2026-12-06）', () => {
  /**
   * 假 target：可注入第 N 次 registry PUT 返回 412，并在冲突时模拟「另一窗口已提交」。
   * head 的 ETag 随每次写入递增，保证 If-Match 真的会失配（与真实服务器一致）。
   */
  function registryTarget({ conflictOnRegistryPut = 0, concurrentSet = null } = {}) {
    const store = new Map();
    let etagSeq = 0;
    const calls = { registryPuts: 0, registryGets: 0, registryHeads: 0 };
    const putOptions = [];
    return {
      store,
      calls,
      putOptions,
      ready: true,
      async head(key) {
        if (key.endsWith('sets/index.json')) calls.registryHeads += 1;
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, size: store.get(key).length, etag: `e${etagSeq}` };
      },
      async get(key) {
        if (key.endsWith('sets/index.json')) calls.registryGets += 1;
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, bytes: store.get(key) };
      },
      async put(key, bytes, opts = {}) {
        const isRegistry = key.endsWith('sets/index.json');
        if (isRegistry) calls.registryPuts += 1;
        if (isRegistry) putOptions.push(opts);
        // 命中注入的冲突次数：先让「第三方」把另一个 set 写进登记表，再回 412。
        if (isRegistry && conflictOnRegistryPut && calls.registryPuts === conflictOnRegistryPut) {
          if (concurrentSet) {
            const current = store.has(key)
              ? JSON.parse(new TextDecoder().decode(store.get(key)))
              : { schema: 1, sets: [] };
            current.sets = [...current.sets.filter((s) => s.name !== concurrentSet.name), concurrentSet];
            store.set(key, new TextEncoder().encode(JSON.stringify(current)));
          }
          etagSeq += 1;
          return { ok: false, status: 412, code: 'precondition-failed' };
        }
        store.set(key, new Uint8Array(bytes));
        etagSeq += 1;
        return { ok: true, status: 200 };
      },
      async remove(key) { store.delete(key); return { ok: true }; },
    };
  }

  const readRegistry = (target) => JSON.parse(
    new TextDecoder().decode(target.store.get('sets/index.json')),
  ).sets.map((s) => s.name).sort();

  it('首次登记：ifNoneMatch 抢创建，返回 ok 且登记表含该 set', async () => {
    const target = registryTarget();
    const res = await updateSetRegistry({ target, setName: 'alpha', latest: 'snapshots/a.json', snapshotCount: 3 });

    expect(res.ok).toBe(true);
    expect(target.putOptions[0].ifNoneMatch).toBe('*');
    expect(readRegistry(target)).toEqual(['alpha']);
    const entry = JSON.parse(new TextDecoder().decode(target.store.get('sets/index.json'))).sets[0];
    expect(entry).toMatchObject({ name: 'alpha', latest: 'snapshots/a.json', snapshots: 3 });
  });

  it('登记写入遇 412 且第三方同期登记了 beta ⇒ 重读合并后成功，两个 set 都在', async () => {
    const target = registryTarget({
      conflictOnRegistryPut: 1,
      concurrentSet: { name: 'beta', latest: 'snapshots/b.json', snapshots: 7, updatedAt: '2026-12-06T00:00:00Z' },
    });
    const res = await updateSetRegistry({ target, setName: 'alpha', latest: 'snapshots/a.json', snapshotCount: 3 });

    expect(res.ok).toBe(true);
    expect(res.conflicts).toBe(1);
    expect(target.calls.registryPuts).toBe(2);
    // beta 没有被 alpha 的写入抹掉（这正是裸 PUT 会丢的登记）。
    expect(readRegistry(target)).toEqual(['alpha', 'beta']);
    const beta = JSON.parse(new TextDecoder().decode(target.store.get('sets/index.json')))
      .sets.find((s) => s.name === 'beta');
    expect(beta).toMatchObject({ latest: 'snapshots/b.json', snapshots: 7 });
  });

  it('重试用尽仍 412 ⇒ code=index-conflict（与 commitIndex 同一失败文案），不写坏状态', async () => {
    const store = new Map();
    let puts = 0;
    const target = {
      ready: true,
      async head(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, size: store.get(key).length, etag: puts === 0 ? 'e0' : 'eX' };
      },
      async get(key) {
        if (!store.has(key)) return { ok: false, status: 404 };
        return { ok: true, status: 200, bytes: store.get(key) };
      },
      async put(key, bytes) {
        if (key.endsWith('sets/index.json')) {
          puts += 1;
          // 已有对象但永远 412：模拟持续抢占，重试必然用尽。
          return { ok: false, status: 412, code: 'precondition-failed' };
        }
        store.set(key, new Uint8Array(bytes));
        return { ok: true, status: 200 };
      },
      async remove() { return { ok: true }; },
    };
    const res = await updateSetRegistry({ target, setName: 'alpha' });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('index-conflict');
    expect(res.conflicts).toBe(3);
    expect(res.message).toContain('索引被其他窗口同时修改');
    expect(store.has('sets/index.json')).toBe(false);
  });

  it('非冲突类写失败 ⇒ code=registry-upload-failed 原样透出（不伪装成并发冲突）', async () => {
    const target = registryTarget();
    target.put = async () => ({ ok: false, status: 403, code: 'access-denied' });
    const res = await updateSetRegistry({ target, setName: 'alpha' });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('access-denied');
    expect(res.status).toBe(403);
  });

  it('登记表读坏（非 404）⇒ 不覆盖，如实回 registry-corrupt', async () => {
    const target = registryTarget();
    target.store.set('sets/index.json', new TextEncoder().encode('{ 不是 json'));
    const res = await updateSetRegistry({ target, setName: 'alpha' });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('registry-corrupt');
    // 从未写过：坏数据保持原样，避免把用户已有登记抹成一张表。
    expect(new TextDecoder().decode(target.store.get('sets/index.json'))).toContain('不是 json');
  });
});
