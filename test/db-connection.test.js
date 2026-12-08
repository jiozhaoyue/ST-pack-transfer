/**
 * IndexedDB 适配层的连接健壮性（2026-12-06）
 *
 * 对应交接清单第四节 B.6：
 * - 连接被浏览器异常关闭（onclose）时必须置空单例，否则后续 transaction 全部抛
 *   InvalidStateError，只能刷新页面恢复；
 * - `listStoredFiles` 必须监听事务 abort/error：只监听游标 onerror 时，
 *   事务在遍历中被中止会让 Promise 永不 settle（界面卡在「加载清单…」）。
 *
 * 这里用最小 IDB 桩（`window.indexedDB` + 可派发事件的 transaction）驱动真实模块代码，
 * 不走 fake-indexeddb —— 目标是验证**监听接线**，而不是复现浏览器存储实现。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** 可手动触发事件的 IDB 桩。 */
function makeStub({ records = [], closeOnVersionChange = false } = {}) {
  const listeners = { abort: [], error: [], complete: [] };
  const tx = {
    error: null,
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    onabort: null,
    onerror: null,
    oncomplete: null,
    objectStore() {
      let cursorIndex = 0;
      return {
        openCursor() {
          const req = {};
          const pump = () => {
            if (cursorIndex >= records.length) {
              req.onsuccess?.({ target: { result: null } });
              return;
            }
            const value = records[cursorIndex];
            cursorIndex += 1;
            req.onsuccess?.({
              target: {
                result: {
                  value,
                  continue: () => queueMicrotask(pump),
                },
              },
            });
          };
          queueMicrotask(pump);
          return req;
        },
      };
    },
    fire(type, error = null) {
      tx.error = error;
      if (typeof tx[`on${type}`] === 'function') tx[`on${type}`]();
      for (const fn of listeners[type] || []) fn();
    },
  };
  const db = {
    closed: false,
    onclose: null,
    onversionchange: null,
    transaction: () => tx,
    close() { db.closed = true; },
  };
  const openRequest = { result: db, error: null };
  const fakeIDB = {
    open: () => {
      queueMicrotask(() => openRequest.onsuccess?.({ target: { result: db } }));
      return openRequest;
    },
  };
  return { db, tx, fakeIDB, openRequest };
}

describe('db.js · 连接与事务的失效路径', () => {
  const g = globalThis;
  let savedWindow;

  beforeEach(() => {
    savedWindow = g.window;
    vi.resetModules();
  });

  afterEach(() => {
    if (savedWindow === undefined) delete g.window;
    else g.window = savedWindow;
    vi.resetModules();
  });

  it('onclose 触发后置空单例，下一次 openDb 重新打开连接', async () => {
    const stub = makeStub();
    let opens = 0;
    g.window = {
      indexedDB: { open: (...args) => { opens += 1; return stub.fakeIDB.open(...args); } },
    };
    const { openDb } = await import('../src/storage/db.js');
    const first = await openDb();
    expect(first).toBe(stub.db);
    expect(opens).toBe(1);

    // 浏览器异常关闭连接（配额回收 / 隐私模式退出）⇒ onclose。
    stub.db.onclose?.();
    const second = await openDb();
    expect(second).toBe(stub.db);
    // 单例已被置空 ⇒ 重新发起了一次 open（若仍持有旧引用，这里会是 1）。
    expect(opens).toBe(2);
  });

  it('onversionchange 会关闭旧连接并置空单例', async () => {
    const stub = makeStub();
    let opens = 0;
    g.window = {
      indexedDB: { open: (...args) => { opens += 1; return stub.fakeIDB.open(...args); } },
    };
    const { openDb } = await import('../src/storage/db.js');
    await openDb();
    stub.db.onversionchange?.();
    expect(stub.db.closed).toBe(true);
    await openDb();
    expect(opens).toBe(2);
  });

  it('listStoredFiles 在事务 abort 时 reject，不悬挂', async () => {
    // 造一个「游标永远不回调、事务随即中止」的桩：
    // 只监听 cursor.onerror 的实现会永远 pending，这正是本用例要拦的缺陷。
    const listeners = { abort: [] };
    const stuckTx = {
      error: null,
      addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      objectStore: () => ({ openCursor: () => ({}) }),
    };
    const stuckDb = {
      transactionCalls: 0,
      transaction() {
        stuckDb.transactionCalls += 1;
        return stuckTx;
      },
      onclose: null,
      onversionchange: null,
    };
    g.window = {
      indexedDB: { open: () => { const req = { result: stuckDb, error: null }; queueMicrotask(() => req.onsuccess?.({ target: { result: stuckDb } })); return req; } },
    };
    const { openDb, listStoredFiles } = await import('../src/storage/db.js');
    // 预热单例：确保后续 listStoredFiles 用的就是 stuckDb。
    await openDb();

    const pending = listStoredFiles();
    for (let i = 0; i < 20 && !stuckDb.transactionCalls; i += 1) {
      // eslint-disable-next-line no-await-in-loop —— 有界等待桩接线，不是业务轮询
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(stuckDb.transactionCalls).toBe(1);
    // 实现用的是 IDBTransaction 的 `onabort` 属性（真实 DOM 事件属性），
    // 不是 addEventListener —— 断言回调确实挂上。
    expect(typeof stuckTx.onabort).toBe('function');
    stuckTx.error = new Error('transaction aborted');
    stuckTx.onabort();

    await expect(pending).rejects.toThrow(/transaction aborted/);
  });

  it('listStoredFiles 正常完成时返回按 createdAt 倒序的清单（transaction 桩无事件也能完成）', async () => {
    const records = [
      { id: 'a', name: 'a.zip', size: 1, role: 'source', origin: 'upload', createdAt: 1 },
      { id: 'b', name: 'b.zip', size: 2, role: 'output', origin: 'converted', createdAt: 5 },
    ];
    const stub = makeStub({ records });
    // 去掉事务事件方法：模拟极简桩（无 addEventListener），走 request 完成即兑现的分支。
    delete stub.tx.addEventListener;
    g.window = { indexedDB: stub.fakeIDB };
    const { listStoredFiles } = await import('../src/storage/db.js');
    const rows = await listStoredFiles();
    expect(rows.map((r) => r.id)).toEqual(['b', 'a']);
  });
});
