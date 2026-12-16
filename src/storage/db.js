/**
 * IndexedDB 存储适配层 (零额外依赖，纯原生 Promise 封装)
 * 提供数据包暂存、会话工作区记忆、用户偏好持久化与存储容量统计。
 *
 * DB_VERSION 2 (ui-unify)：files store 增加 origin/group 字段，
 * 支持统一工作区单列表按来源分类（上传/宿主导出/转换生成/增量补丁/分卷）。
 * 旧 v1 记录在 onupgradeneeded 中按 role 映射 origin，升级无损。
 *
 * DB_VERSION 3 (backup-plans)：新增 `backups` store（keyPath `id`）存放备份计划。
 * v2 → v3 是**纯新增**：不触碰 files / workspace / preferences 的任何存量记录，
 * 故 v1 → v2 的 origin 回填判据（`oldVersion < 2`）保持原样，绝不能被改成 `< 3`
 * ——那会让 v1 老库升级到 v3 时丢失 origin/createdAt 回填。
 */

import { SESSION_SCHEMA_VERSION } from '../core/migration-session.js';
import { opfsReadFile, opfsRemove, opfsClearDir } from './opfs-files.js';
import { logger } from '../core/logger.js';

const DB_NAME = 'st_zip_converter_db';
const DB_VERSION = 3;

const STORES = {
  FILES: 'files',
  WORKSPACE: 'workspace',
  PREFERENCES: 'preferences',
  BACKUPS: 'backups',
};

/** 全部 store 名（升级与清空路径引用同一份清单，避免漏项）。 */
export const STORE_NAMES = Object.freeze(Object.values(STORES));

/**
 * 数据包来源枚举（单列表来源徽标）
 * upload        用户上传/拖入的源包
 * host-export   宿主酒馆拉取的数据
 * converted     转换生成的产物
 * delta         增量补丁包（基于基准 ZIP 差量）
 * split-part    智能分卷切片（组内关联）
 * export-copy   导出区副本复制回导入区后的独立副本（与源解耦，删除互不影响）
 * vault         历史私有格式仓条目（旧 vault-store 写入；模块 2026-10-27 已删除，
 *               该取值仅用于读取旧记录，不再产生新条目）
 */
export const ORIGINS = Object.freeze({
  UPLOAD: 'upload',
  HOST_EXPORT: 'host-export',
  LAN: 'lan',
  CONVERTED: 'converted',
  DELTA: 'delta',
  SPLIT_PART: 'split-part',
  EXPORT_COPY: 'export-copy',
  SOURCE_BACKUP: 'source-backup',
  REPORT: 'report',
  TARGET_BACKUP: 'target-backup',
  CLOUD_RESTORE: 'cloud-restore',
  VAULT: 'vault',
});

/** ORIGINS 枚举的全部合法取值（saveFile 入参门禁用）。 */
const VALID_ORIGINS = new Set(Object.values(ORIGINS));

/**
 * v1 role → v2 origin 迁移映射
 * v1 metadata 中带分卷/增量标记的记录优先归类
 */
function migrateRoleToOrigin(record) {
  const meta = record.metadata || {};
  if (meta.isSplitPart || meta.partIndex != null || meta.partTotal != null) {
    return ORIGINS.SPLIT_PART;
  }
  if (meta.isDelta || meta.deltaBase) {
    return ORIGINS.DELTA;
  }
  if (record.role === 'output') {
    return ORIGINS.CONVERTED;
  }
  return ORIGINS.UPLOAD;
}

/**
 * 归一化记录：v1 残留记录（升级中断等）在读取时兜底补齐 origin 字段
 */
function normalizeRecord(record) {
  if (!record) return record;
  if (!record.origin) {
    record.origin = migrateRoleToOrigin(record);
  }
  return record;
}

let dbInstance = null;
let dbOpenPromise = null;

/**
 * 检查当前环境是否支持 IndexedDB
 * @returns {boolean}
 */
export function isStorageSupported() {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

/**
 * 打开或获取数据库单例连接（并发调用共享同一在途 open Promise，避免启动阶段打开重复连接）
 * @returns {Promise<IDBDatabase|null>}
 */
export async function openDb() {
  if (!isStorageSupported()) return null;
  if (dbInstance) return dbInstance;
  if (dbOpenPromise) return dbOpenPromise;

  dbOpenPromise = new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORES.FILES)) {
        db.createObjectStore(STORES.FILES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.WORKSPACE)) {
        db.createObjectStore(STORES.WORKSPACE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORES.PREFERENCES)) {
        db.createObjectStore(STORES.PREFERENCES, { keyPath: 'key' });
      }
      // v2 → v3：备份计划表（纯新增，不迁移任何存量记录）。
      if (!db.objectStoreNames.contains(STORES.BACKUPS)) {
        db.createObjectStore(STORES.BACKUPS, { keyPath: 'id' });
      }

      // v1 → v2：为存量记录补 origin/createdAt（group 读取侧已用 `val.group || null` 兜底）
      // ⚠ 判据必须保持 `< 2`：这是「历史数据格式迁移」的判据，与当前版本号无关。
      if (event.oldVersion < 2) {
        const store = event.target.transaction.objectStore(STORES.FILES);
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = (ev) => {
          const cursor = ev.target.result;
          if (!cursor) return;
          const record = cursor.value;
          let changed = false;
          if (!record.origin) {
            record.origin = migrateRoleToOrigin(record);
            changed = true;
          }
          // createdAt 独立判定：即便记录已有 origin，缺 createdAt 也要补齐，
          // 否则 listStoredFiles 按 createdAt 倒序时该记录会排到末尾。
          if (!record.createdAt) {
            record.createdAt = Date.now();
            changed = true;
          }
          if (changed) cursor.update(record);
          cursor.continue();
        };
      }
    };

    request.onsuccess = () => {
      dbInstance = request.result;
      // 两个失效回调都必须把单例置空：
      // - onversionchange：别的标签页要升级 schema 时本连接必须让路（否则对方 blocked）；
      // - onclose：浏览器在异常关闭（磁盘满、配额回收、隐私模式退出）时**直接关连接**，
      //   若仍持有引用，后续 transaction() 会抛 InvalidStateError，且永远得不到新连接。
      // 此前只处理 onversionchange，异常关闭后整个会话的存储读写全部失败（只能刷新页面）。
      dbInstance.onversionchange = () => {
        try { dbInstance?.close(); } catch { /* 已关闭 */ }
        dbInstance = null;
      };
      dbInstance.onclose = () => {
        dbInstance = null;
      };
      resolve(dbInstance);
    };

    request.onerror = () => {
      console.warn('打开 IndexedDB 失败:', request.error);
      reject(request.error);
    };

    /* 2026-11-18：版本升级被其他标签页的旧连接阻塞（blocked）时，若无监听则本 Promise
       永不 settle——初始化静默挂起、上层无任何报错。onversionchange 已让旧连接尽快
       close；这里再加限时拒绝（有界等待 L1-MR-7），把「升不了级」变成显式失败，
       上层会走内存态降级路径而不是无限等。 */
    let blockedTimer = null;
    const clearBlockedTimer = () => { if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = null; } };
    request.onblocked = () => {
      console.warn('IndexedDB 版本升级被其他标签页阻塞（blocked），等待旧连接释放…');
      if (blockedTimer) return;
      blockedTimer = setTimeout(() => {
        blockedTimer = null;
        // 超时后尽力「关闭」这次打开请求：清掉回调避免迟到事件重复 settle，
        // 若 request.result 已可用（旧连接被释放）则顺手 close，防连接泄漏。
        // 注意 IndexedDB 的 open request 没有 cancel()；dbInstance 仍未赋值，
        // 所以这里只做本地清理，不污染单例。状态复位由上层走内存降级路径完成。
        try {
          request.onerror = null;
          request.onsuccess = null;
          request.onblocked = null;
          if (request.result && typeof request.result.close === 'function') request.result.close();
        } catch (err) {
          console.warn('[db] blocked 超时清理打开请求时出错（忽略）:', err);
        }
        reject(new DOMException('IndexedDB 版本升级被阻塞超时（其他标签页占用旧连接）', 'TimeoutError'));
      }, 10_000);
    };
    const prevSuccess = request.onsuccess;
    request.onsuccess = (ev) => { clearBlockedTimer(); dbOpenPromise = null; prevSuccess.call(request, ev); };
    const prevError = request.onerror;
    request.onerror = (ev) => { clearBlockedTimer(); dbOpenPromise = null; prevError.call(request, ev); };
  }).catch((err) => {
    dbOpenPromise = null;
    throw err;
  });
  return dbOpenPromise;
}

/**
 * 通用事务 Promise 执行包装
 * @param {string} storeName
 * @param {'readonly'|'readwrite'} mode
 * @param {function(IDBObjectStore): IDBRequest} operation
 * @returns {Promise<any>}
 */
async function runTransaction(storeName, mode, operation) {
  const db = await openDb();
  if (!db) return null;

  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const request = operation(store);
    let result;

    // request.onsuccess 只代表「单次操作执行完」，不等于「事务已提交」。
    // 配额超限（QuotaExceededError）等错误发生在提交阶段：若在 onsuccess 里 resolve，
    // 上层会误判写入成功（假成功）。改为记录结果、等 tx.oncomplete 才兑现，
    // 并在 tx.onerror / tx.onabort 时 reject，暴露真实落盘结果。
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => { /* 由 tx.onerror / tx.onabort 统一 reject，避免重复 settle */ };

    if (tx && typeof tx.addEventListener === 'function') {
      // 真实 IDBTransaction：以事务完成为准，保留返回 request.result 的语义（oncomplete 里取）
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || request.error);
      tx.onabort = () => reject(tx.error || request.error || new Error('IndexedDB 事务被中止'));
    } else {
      // 极简事务桩（无事件系统，如单测的 fake transaction）不会派发 complete，
      // 退回「请求成功即兑现」，避免此类桩下 Promise 永不 settle。真实环境不走此分支。
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }
  });
}

/**
 * 暂存上传的原始数据包或生成包
 * @param {object} item
 * @param {string} [item.id] 唯一标识
 * @param {string} item.name 文件名
 * @param {number} [item.size] 字节数
 * @param {Blob|File} item.blob 实际二进制数据
 * @param {string} [item.layout] 识别出的布局
 * @param {'source'|'output'} [item.role='source'] 文件角色
 * @param {object} [item.metadata] 附加元数据
 * @returns {Promise<string|null>}
 */
/**
 * 大 Blob 写入序列化队列：
 * 大包 put 会占据 IndexedDB 事务与磁盘 IO，多个大包同时写会造成写入抖动与
 * 事件循环长任务。所有 saveFile 请求进入单队列串行执行，调用方 promise 语义
 * 不变（await 到自己那条写完），但避免与压缩/转换热路径同时争抢 IO。
 */
let writeQueue = Promise.resolve();
const LARGE_BLOB_THRESHOLD = 16 * 1024 * 1024; // 16MB 以上视为大包，走队列

/**
 * 暂存上传的原始数据包或生成包
 * @param {object} item
 * @param {string} [item.id] 唯一标识
 * @param {string} item.name 文件名
 * @param {number} [item.size] 字节数
 * @param {Blob|File} item.blob 实际二进制数据
 * @param {string} [item.layout] 识别出的布局
 * @param {'source'|'output'} [item.role='source'] 文件角色（v1 兼容字段）
 * @param {string} [item.origin] 来源标记 (ORIGINS 枚举)，未提供时按 role 推断
 * @param {string} [item.group] 分卷组/增量链归属 id
 * @param {string} [item.opfsName] OPFS 文件名（提供时 `blob` 可为空，读取时按需打开）
 * @param {string} [item.opfsDir] OPFS 目录名（默认 packages）
 * @param {object} [item.metadata] 附加元数据
 * @returns {Promise<string|null>}
 */
export async function saveFile({
  id, name, size, blob, layout, role = 'source', origin, group = null,
  opfsName = null, opfsDir = null, metadata = {},
}) {
  if (!isStorageSupported()) return null;
  const fileId = id || `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  // origin 越界门禁：只接受 ORIGINS 枚举值；非法值（如 workbench-view 的 'demo'）
  // 回落按 role 推断并告警一次，避免任意字符串污染单列表来源分类。
  let resolvedOrigin = origin;
  if (resolvedOrigin !== undefined && resolvedOrigin !== null && resolvedOrigin !== '') {
    if (!VALID_ORIGINS.has(resolvedOrigin)) {
      logger.warn(`[db] saveFile 收到非法 origin=${String(resolvedOrigin)}，回落 migrateRoleToOrigin({ role })`);
      resolvedOrigin = migrateRoleToOrigin({ role, metadata });
    }
  } else {
    resolvedOrigin = migrateRoleToOrigin({ role, metadata });
  }
  const record = {
    id: fileId,
    name,
    size: size || blob?.size || 0,
    blob: opfsName ? null : blob,
    layout: layout || 'unknown',
    role,
    origin: resolvedOrigin,
    group,
    metadata,
    createdAt: Date.now(),
  };
  if (opfsName) {
    record.opfsName = opfsName;
    record.opfsDir = opfsDir || 'packages';
  }

  const doPut = () => runTransaction(STORES.FILES, 'readwrite', (store) => store.put(record));

  // OPFS 索引记录本身没有大 blob，无需进入大包串行队列
  if (record.size >= LARGE_BLOB_THRESHOLD && !opfsName) {
    // 大包串行排队：前一个大包写完再写下一个，IO 与转换管线解耦
    const task = writeQueue.then(doPut, doPut);
    writeQueue = task.catch(() => {});
    await task;
  } else {
    await doPut();
  }
  return fileId;
}

/**
 * 原位更新已存数据包记录的 layout（保留原 id / blob / opfsName / createdAt / origin），
 * 用于扫描识别完成后的落盘与旧版 `unknown` 记录自愈。
 * @param {string} id
 * @param {string} layout
 * @returns {Promise<boolean>}
 */
export async function updateFileLayout(id, layout) {
  if (!isStorageSupported() || !id || !layout || layout === 'unknown') return false;
  const existing = await runTransaction(STORES.FILES, 'readonly', (store) => store.get(id)).catch(() => null);
  if (!existing) return false;
  if (existing.layout === layout) return true;
  const doUpdate = async () => {
    const fresh = await runTransaction(STORES.FILES, 'readonly', (store) => store.get(id)).catch(() => null);
    if (!fresh || fresh.layout === layout) return;
    await runTransaction(STORES.FILES, 'readwrite', (store) => store.put({ ...fresh, layout }));
  };
  if ((existing.size || 0) >= LARGE_BLOB_THRESHOLD && !existing.opfsName) {
    const task = writeQueue.then(doUpdate, doUpdate);
    writeQueue = task.catch(() => {});
    await task;
  } else {
    await doUpdate();
  }
  return true;
}

/**
 * 获取暂存数据包记录
 * @param {string} id
 * @returns {Promise<{id: string, name: string, size: number, blob: Blob, layout: string, role: string, origin: string, group: string|null, metadata: object}|null>}
 */
export async function getFile(id) {
  if (!isStorageSupported() || !id) return null;
  const record = normalizeRecord(await runTransaction(STORES.FILES, 'readonly', (store) => store.get(id)));
  if (record && !record.blob && record.opfsName) {
    const file = await opfsReadFile(record.opfsDir || 'packages', record.opfsName);
    if (file) record.blob = file;
  }
  return record;
}

/**
 * 删除指定暂存的数据包（OPFS 索引记录连同底层文件一起删除）
 * @param {string} id
 */
export async function deleteFile(id) {
  if (!isStorageSupported() || !id) return;
  const record = await runTransaction(STORES.FILES, 'readonly', (store) => store.get(id));
  await runTransaction(STORES.FILES, 'readwrite', (store) => store.delete(id));
  if (record?.opfsName) {
    await opfsRemove(record.opfsDir || 'packages', record.opfsName);
  }
}

/**
 * 获取暂存文件清单（不含 blob 大对象）
 * @param {'source'|'output'|null} [roleFilter] v1 兼容过滤
 * @param {string|null} [originFilter] v2 来源过滤 (ORIGINS 枚举)
 * @returns {Promise<Array<{id: string, name: string, size: number, layout: string, role: string, origin: string, group: string|null, metadata: object, createdAt: number}>>}
 */
export async function listStoredFiles(roleFilter = null, originFilter = null) {
  if (!isStorageSupported()) return [];
  const db = await openDb();
  if (!db) return [];

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.FILES, 'readonly');
    const store = tx.objectStore(STORES.FILES);
    const list = [];
    const cursorReq = store.openCursor();
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error || new Error('IndexedDB 读取清单失败'));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(list.sort((a, b) => b.createdAt - a.createdAt));
    };

    cursorReq.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        const val = normalizeRecord(cursor.value);
        const role = val.role || 'source';
        const origin = val.origin || ORIGINS.UPLOAD;
        const roleOk = !roleFilter || role === roleFilter;
        const originOk = !originFilter || origin === originFilter;
        if (roleOk && originOk) {
          list.push({
            id: val.id,
            name: val.name,
            size: val.size,
            layout: val.layout,
            role,
            origin,
            group: val.group || null,
            metadata: val.metadata || {},
            createdAt: val.createdAt,
          });
        }
        cursor.continue();
      } else {
        done();
      }
    };
    cursorReq.onerror = () => fail(cursorReq.error);
    // 游标成功不等于事务成功：浏览器可能在遍历中回收连接/中止事务（onabort），
    // 只监听 cursor.onerror 会让 Promise **永不 settle**（初始化卡在「加载清单…」）。
    // 真实 IDBTransaction 才有事件方法；单测桩没有，故做特性检测。
    if (tx && typeof tx.addEventListener === 'function') {
      tx.onabort = () => fail(tx.error);
      tx.onerror = () => fail(tx.error);
      tx.oncomplete = () => done();
    }
  });
}

/**
 * 获取所有已上传/暂存的源包
 */
export async function listSourceFiles() {
  return listStoredFiles('source');
}

/**
 * 获取所有已转换生成的产物包
 */
export async function listOutputFiles() {
  return listStoredFiles('output');
}

/**
 * 统计暂存用量（含按来源分组明细，供用量看板渲染）
 * @returns {Promise<{ count: number, totalBytes: number, byOrigin: Record<string, {count: number, totalBytes: number}> }>}
 */
export async function getStorageUsage() {
  const files = await listStoredFiles();
  let totalBytes = 0;
  const byOrigin = {};
  for (const f of files) {
    totalBytes += (f.size || 0);
    const bucket = byOrigin[f.origin] || (byOrigin[f.origin] = { count: 0, totalBytes: 0 });
    bucket.count += 1;
    bucket.totalBytes += (f.size || 0);
  }
  return {
    count: files.length,
    totalBytes,
    byOrigin,
  };
}

/**
 * 查询浏览器存储配额（用量看板配额条）
 *
 * 读不到时返回 { available:false, usage:null, quota:null }，**绝不返回 0**——
 * 0 是「用量为零」的假数据，会误导配额条显示成空/满。调用方应以 available 判定，
 * 不可用时在界面显示「未提供」（G-34：读不到显示未提供，禁假 0）。
 * @returns {Promise<{ available: boolean, usage: number|null, quota: number|null }>}
 */
export async function getStorageQuota() {
  if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.estimate) {
    return { available: false, usage: null, quota: null };
  }
  try {
    const { usage, quota } = await navigator.storage.estimate();
    const available = typeof usage === 'number' && typeof quota === 'number';
    return available
      ? { available: true, usage, quota }
      : { available: false, usage: null, quota: null };
  } catch (err) {
    console.warn('[db] 读取存储配额失败（按未提供处理）:', err);
    return { available: false, usage: null, quota: null };
  }
}

/**
 * 构造要落盘的 `active_session` 记录（**纯函数**，供单测直接验证版本签名）。
 *
 * `schemaVersion` 强制为当前值，且**位于展开之后**——调用方传入同名字段也无法覆盖，
 * 避免"旧会话对象带着自己的 schemaVersion 被原样存回去"。
 *
 * @param {object} state
 * @param {number} [updatedAt=Date.now()]
 * @returns {object}
 */
export function buildWorkspaceRecord(state, updatedAt = Date.now()) {
  return {
    key: 'active_session',
    ...state,
    schemaVersion: SESSION_SCHEMA_VERSION,
    updatedAt,
  };
}

/**
 * 保存工作区状态（当前正在处理的文件、目标平台、类目选择与排除列表）。
 *
 * 写入时**强制带上当前会话版本签名**（`SESSION_SCHEMA_VERSION`）——这是 U-1（2026-10-13）
 * 「禁止兼容旧数据」的写入侧：没有签名的记录下一次读取即被判为不兼容。
 *
 * 覆盖前仍把现有 `active_session` 备份为 `active_session_prev`：那是**不丢用户数据**，
 * 与「兼容旧格式」是两件事（备份保留，格式照样作废）。
 *
 * @param {object} state
 */
export async function saveWorkspaceState(state) {
  if (!isStorageSupported()) return;
  const existing = await loadWorkspaceState();
  if (existing) {
    await runTransaction(STORES.WORKSPACE, 'readwrite',
      (store) => store.put({ ...existing, key: 'active_session_prev' }));
  }
  return runTransaction(STORES.WORKSPACE, 'readwrite', (store) => store.put(buildWorkspaceRecord(state)));
}

/**
 * 加载工作区状态。**原样返回**——不迁移、不清除、不补齐字段。
 * 兼容判定是上层的事（`classifySessionCompatibility`），本层不替用户做「猜着兼容」。
 *
 * @returns {Promise<object|null>}
 */
export async function loadWorkspaceState() {
  if (!isStorageSupported()) return null;
  return runTransaction(STORES.WORKSPACE, 'readonly', (store) => store.get('active_session'));
}

/**
 * 保存用户全局偏好
 * @param {object} preferences
 */
export async function savePreferences(preferences) {
  if (!isStorageSupported()) return;
  const record = {
    key: 'user_preferences',
    ...preferences,
    updatedAt: Date.now(),
  };
  return runTransaction(STORES.PREFERENCES, 'readwrite', (store) => store.put(record));
}

/**
 * 读取用户全局偏好
 * @returns {Promise<object|null>}
 */
export async function loadPreferences() {
  if (!isStorageSupported()) return null;
  return runTransaction(STORES.PREFERENCES, 'readonly', (store) => store.get('user_preferences'));
}

/* ────────────────────── 备份计划（backups store，DB_VERSION 3） ────────────────────── */

/**
 * 保存（新增或覆盖）一条备份计划。
 *
 * 计划形状由 `src/core/backup-plans.js` 的 `normalizeBackupPlan` 定义；本层**不做归一**
 * （存储层不替业务层猜语义），只校验主键存在并落盘。
 *
 * 无 IndexedDB（Node / 单测 / 隐私模式）⇒ 返回 `false` 并 warn，**绝不抛**：
 * import 本模块不能因为环境缺存储而崩。
 *
 * @param {object} plan 归一化后的计划（必须带 `id`）
 * @returns {Promise<boolean>} 是否真正落盘
 */
export async function saveBackupPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    logger.warn('[db] saveBackupPlan 收到非法计划（非对象），已忽略');
    return false;
  }
  const id = typeof plan.id === 'string' ? plan.id.trim() : '';
  if (!id) {
    logger.warn('[db] saveBackupPlan 缺少 id，已忽略（计划必须有稳定主键）');
    return false;
  }
  if (!isStorageSupported()) {
    logger.warn('[db] 当前环境无 IndexedDB，备份计划未持久化（仅本次会话有效）');
    return false;
  }
  try {
    await runTransaction(STORES.BACKUPS, 'readwrite', (store) => store.put({ ...plan, id }));
    return true;
  } catch (err) {
    logger.warn('[db] 保存备份计划失败:', err);
    return false;
  }
}

/**
 * 列出全部备份计划。
 *
 * 读不到（无 IndexedDB / 事务失败 / 库尚未升级）⇒ 返回 `[]`，**绝不抛**；
 * 上层（runner）拿到空数组时按「无计划」处理，不会注册空定时器空转。
 *
 * @returns {Promise<Array<object>>}
 */
export async function listBackupPlans() {
  if (!isStorageSupported()) return [];
  try {
    const rows = await runTransaction(STORES.BACKUPS, 'readonly', (store) => store.getAll());
    if (!Array.isArray(rows)) return [];
    return rows.filter((row) => row && typeof row === 'object' && !Array.isArray(row));
  } catch (err) {
    logger.warn('[db] 读取备份计划失败（按无计划处理）:', err);
    return [];
  }
}

/**
 * 删除指定备份计划。
 *
 * @param {string} id
 * @returns {Promise<boolean>} 是否真正执行了删除
 */
export async function removeBackupPlan(id) {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return false;
  if (!isStorageSupported()) {
    logger.warn('[db] 当前环境无 IndexedDB，备份计划删除被跳过');
    return false;
  }
  try {
    await runTransaction(STORES.BACKUPS, 'readwrite', (store) => store.delete(key));
    return true;
  } catch (err) {
    logger.warn('[db] 删除备份计划失败:', err);
    return false;
  }
}

/**
 * 只清空暂存数据包（files store + OPFS packages），保留工作区会话、设置与偏好。
 * 供设置项「每次加载清空浏览器存储（暂存数据包）」使用。
 */
export async function clearStoredFiles() {
  if (!isStorageSupported()) return;
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.FILES], 'readwrite');
    tx.objectStore(STORES.FILES).clear();
    tx.oncomplete = () => {
      opfsClearDir('packages').catch((err) => {
        console.warn('[db] 清空 OPFS packages 目录失败（IndexedDB 记录已清空）:', err);
      }).finally(resolve);
    };
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 清空所有暂存文件与工作区数据
 *
 * ⚠ **有意不清 `backups`（备份计划）**：这是用户的调度配置，不是缓存数据。
 * 本函数服务于「清空暂存/会话」，把自动化计划一并抹掉属于越权删除——用户下次打开
 * 页面会发现自己建的备份计划无声消失，且没有任何恢复入口。计划只能经
 * `removeBackupPlan(id)` 显式删除。
 */
export async function clearAll() {
  if (!isStorageSupported()) return;
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORES.FILES, STORES.WORKSPACE], 'readwrite');
    tx.objectStore(STORES.FILES).clear();
    tx.objectStore(STORES.WORKSPACE).clear();
    tx.oncomplete = () => {
      opfsClearDir('packages').catch((err) => {
        console.warn('[db] 清空 OPFS packages 目录失败（IndexedDB 记录已清空）:', err);
      }).finally(resolve);
    };
    tx.onerror = () => reject(tx.error);
  });
}
