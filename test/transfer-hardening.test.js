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
import { createS3Client } from '../src/core/s3-client.js';
import { __resetAuthorityCacheForTest, getAuthorityClient } from '../src/storage/authority-store.js';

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