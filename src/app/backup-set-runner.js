/**
 * 内容寻址备份集执行器（S3 / WebDAV 共用）
 *
 * 与 `transfer-runner` 的分工：
 * - `transfer-runner` 负责**单对象分片**（断点、续传、逐片加密）；
 * - 本文件负责**备份集语义**：条目指纹、对象去重、快照清单、保留策略、恢复装配。
 *
 * 不变量：
 * - 对象 key = 明文的 sha256，跨快照共享；只增不改。
 * - 快照清单是**完整**的（列出该版全部条目），所以恢复不依赖快照顺序。
 * - 加密只影响对象与快照的字节，不影响 key：同一明文只加密一次并复用。
 */

import { preUploadGuard } from '../core/sanitize-share.js';
import { sha256Hex } from './transfer-runner.js';
import { zipIo } from '../core/zip-io.js';
/* 运行器层文案统一走 i18n（2026-12-08 守卫扩到 src/app/**）。 */
import { t } from '../i18n/index.js';
import {
  DELTA_MANIFEST_ENTRY,
  assertSnapshotSourceSafe,
  buildIndex,
  buildSnapshot,
  objectName,
  parseIndex,
  parseSnapshot,
  previousEntryMap,
  safeSegment,
  shouldReuseEntry,
  snapshotFileName,
  timestampName,
} from '../core/backup-set.js';
import {
  bytesToHex,
  decryptWithKey,
  deriveKeyFromPassphrase,
  encryptWithKey,
  hexToBytes,
  randomBytes,
  SALT_LEN,
} from '../core/s3-crypto.js';

const INDEX_FILE = 'index.json';
const REGISTRY_FILE = 'sets/index.json';

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();
const decode = (bytes) => TEXT_DECODER.decode(bytes);
const encode = (text) => TEXT_ENCODER.encode(text);
const jsonBytes = (value) => encode(JSON.stringify(value));

/**
 * 快照按时间排序（数值感知）。ts 基础形状 `YYYYMMDD-HHMMSS`，同秒冲突追加 `-N`。
 * 纯字典序会把 `-10` 排在 `-2` 前面 ⇒ 保留策略误把更新的 `-10` 当旧快照删掉。
 */
function compareSnapshotsByTs(a, b) {
  const parse = (snap) => {
    const s = String(snap?.ts || '');
    const m = /^(\d{8}-\d{6})-(\d+)$/.exec(s);
    return m ? { base: m[1], seq: Number(m[2]) || 0 } : { base: s, seq: 0 };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.base !== pb.base) return pa.base.localeCompare(pb.base);
  return pa.seq - pb.seq;
}

async function ensurePath(target, path) {
  if (typeof target.ensureCollection !== 'function') return true;
  const result = await target.ensureCollection(path);
  return result?.ok !== false;
}

async function readIndex(target, setBase) {
  const result = await target.get(`${setBase}/${INDEX_FILE}`);
  if (!result?.ok || !result.bytes) {
    return { ok: false, code: result?.status === 404 ? 'index-missing' : 'index-unreadable', status: result?.status };
  }
  const index = parseIndex(decode(result.bytes));
  if (!index) return { ok: false, code: 'index-corrupt' };
  return { ok: true, index };
}

/**
 * 读任意键的 ETag（乐观锁用）。
 *
 * `etag` 为空有两种含义，调用方必须区分开：
 * - 对象不存在（`exists:false`）⇒ 写时用 `If-None-Match: '*'` 抢「首次创建」；
 * - 对象存在但服务器不给 ETag（部分 WebDAV 代理）⇒ 无锁可用，退回普通 PUT（如实标注，
 *   不假装加锁）。
 */
async function headKey(target, key) {
  if (typeof target?.head !== 'function') return { ok: false, exists: false, etag: '' };
  const result = await target.head(key);
  if (!result?.ok) return { ok: false, exists: Number(result?.status) === 200, etag: '' };
  return { ok: true, exists: true, etag: String(result.etag || '') };
}

/**
 * 条件写 + 冲突重读合并重试的**唯一实现**（G-25 单一真源）。
 *
 * `commitIndex`（备份集 index.json）与 `updateSetRegistry`（sets/index.json 登记表）
 * 的键与文档结构不同，但并发语义完全一致：head 取 ETag → 条件 PUT →
 * 412/409 时重读最新内容、重新构造、退避重试，仍失败则统一 `index-conflict`。
 * 因此把「锁 + 重试」抽在这里，两个调用方只注入自己的 key 与读写适配，
 * 不再各写一套重试逻辑。
 *
 * @param {object} params
 * @param {object} params.target
 * @param {string} params.key 目标对象键
 * @param {() => Promise<{ok:boolean, value?:any, code?:string, status?:number}>} params.readCurrent
 *   读当前内容；404 必须回 `code:'index-missing'` 才能走「首次创建」分支
 * @param {(fresh:any|null) => any} params.buildNext 用最新内容构造下一版（fresh 为 null 表示首次创建）
 * @param {number} [params.attempts=3] 最多尝试次数（含首次）
 * @param {string} [params.uploadFailureCode='index-upload-failed'] 非冲突类写失败的原因码
 * @returns {Promise<{ok:boolean, value?:any, code?:string, status?:number, conflicts?:number, locked?:boolean, message?:string}>}
 */
async function commitWithLock({
  target,
  key,
  readCurrent,
  buildNext,
  attempts = 3,
  retryDelayMs = 50,
  signal = null,
  uploadFailureCode = 'index-upload-failed',
} = {}) {
  let conflicts = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) return { ok: false, code: 'aborted' };
    const head = await headKey(target, key);
    const current = await readCurrent();
    if (!current.ok && current.code !== 'index-missing') {
      return { ok: false, code: current.code, status: current.status };
    }
    const next = buildNext(current.ok ? current.value : null);
    // 无 ETag 可用（服务器不给）⇒ 条件退化为「对象必须不存在」或完全不加锁；
    // 无论哪种都如实回传 `locked` 让上层知道这次写入没有并发保护。
    const condition = head.etag ? { ifMatch: head.etag } : (head.exists ? {} : { ifNoneMatch: '*' });
    const written = await target.put(key, jsonBytes(next), { contentType: 'application/json', ...condition });
    if (written?.ok) {
      return { ok: true, value: next, conflicts, locked: Boolean(head.etag) };
    }
    if (written?.code === 'precondition-failed' || Number(written?.status) === 412 || Number(written?.status) === 409) {
      conflicts += 1;
      if (attempt + 1 >= attempts) break;
      const delay = Math.min(400, retryDelayMs * (2 ** attempt));
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    return { ok: false, code: written?.code || uploadFailureCode, status: written?.status };
  }
  return {
    ok: false,
    code: 'index-conflict',
    conflicts,
    /* 文案走 i18n；`code` 才是调用方判定的依据（文案可翻译，code 不可变）。 */
    message: `${t('app.runner.indexConflict')}（${t('app.runner.indexConflictHint')}）`,
  };
}

/**
 * 带乐观锁提交 `index.json`。
 *
 * 为什么需要（审计 §A.2）：两个标签页同时备份同一 set 时，后写会**静默覆盖**前写的
 * 索引 ⇒ 其中一张快照从索引里消失（对象还在，但再也列不出来）。这里用
 * `If-Match: <etag>` / `If-None-Match: '*'` 让冲突暴露成 412，再重读合并重试。
 *
 * @param {object} params
 * @param {object} params.target
 * @param {string} params.setBase
 * @param {(fresh:object|null) => object} params.buildNext 用最新索引构造下一版索引
 * @param {number} [params.attempts=3] 最多尝试次数（含首次）
 * @returns {Promise<{ok:boolean, index?:object, code?:string, status?:number, conflicts?:number, locked?:boolean, message?:string}>}
 */
async function commitIndex({ target, setBase, buildNext, attempts = 3, retryDelayMs = 50, signal = null } = {}) {
  const out = await commitWithLock({
    target,
    key: `${setBase}/${INDEX_FILE}`,
    // 适配层：readIndex 的 `{ok,index}` 形状转成锁内核的 `{ok,value}`，失败码原样透传。
    readCurrent: async () => {
      const current = await readIndex(target, setBase);
      return current.ok ? { ok: true, value: current.index } : current;
    },
    buildNext,
    attempts,
    retryDelayMs,
    signal,
  });
  if (!out.ok) return out;
  return { ok: true, index: out.value, conflicts: out.conflicts, locked: out.locked };
}

/**
 * 上传一个备份集快照。
 *
 * @param {object} params
 * @param {object} params.target createTransferTarget 产物
 * @param {string} params.setBase 备份集根 key（含用户前缀）
 * @param {string} params.setName 备份集显示名
 * @param {Array<{path:string,size:number,crc32:number|null,read:Function}>} params.entries
 * @param {string} [params.sourceName] 源包名（写进快照）
 * @param {boolean} [params.sourceIsDelta=false] 源包已知是增量补丁（用户/导入元数据给出的确定事实）
 * @param {boolean} [params.isDelta] `sourceIsDelta` 的别名（调用方更常用的写法）
 * @param {string} [params.passphrase] 非空即启用加密
 * @param {number} [params.retention=10] 保留最近 N 张快照
 */
export async function uploadBackupSet({
  target,
  setBase,
  setName,
  entries,
  sourceName = '',
  sourceIsDelta = false,
  isDelta,
  passphrase = '',
  retention = 10,
  onProgress,
  signal,
  crypto = globalThis.crypto,
  requireSanitizedGuard = false,
} = {}) {
  if (!target?.ready) return { ok: false, code: 'not-configured' };
  if (!Array.isArray(entries) || !entries.length) return { ok: false, code: 'empty-package' };

  /* 完整快照语义门禁（审计 §C.3 链路陷阱 5，最高优先级）：
     增量补丁只含变更项，一旦进入 set 就像一张「完整」快照 ⇒ 恢复时目标端被部分覆盖。
     这里是**上传入口最前面**：命中即直接失败，不 ensurePath、不写 index、不传任何对象。
     禁止降级成「警告后继续」，也禁止在这里偷偷把补丁合并（合并是恢复侧的事）。 */
  const deltaGuard = assertSnapshotSourceSafe({
    name: sourceName || setName,
    isDelta: isDelta ?? sourceIsDelta,
    entries,
  });
  if (!deltaGuard.ok) {
    return {
      ok: false,
      code: deltaGuard.code,
      message: deltaGuard.message,
      reason: `${deltaGuard.message}：${deltaGuard.name || sourceName || setName || ''}`.trim(),
      deltaManifest: entries.some?.(
        (entry) => String(entry?.path ?? '').toLowerCase() === DELTA_MANIFEST_ENTRY,
      ) || false,
    };
  }

  // 本地脱敏门禁：备份集是**逐条目**上传到远端的（与单对象分片包不同，
  // 这里每个条目都会独立成为远端对象），未过门禁即硬阻断。
  // 强制模式：`entry.content` 缺失时无法判定文本 → 由 preUploadGuard 的路径规则说话；
  // 但**根本没有条目**时已在上面按 empty-package 拒绝。
  if (requireSanitizedGuard) {
    try {
      preUploadGuard(entries.map((entry) => ({ path: entry?.path, content: entry?.content })));
    } catch (guardErr) {
      return { ok: false, code: 'sensitive-guard-blocked', reason: guardErr.message };
    }
  }

  await ensurePath(target, setBase);
  await ensurePath(target, `${setBase}/objects`);
  await ensurePath(target, `${setBase}/snapshots`);

  const current = await readIndex(target, setBase);
  let index = null;
  if (current.ok) index = current.index;
  else if (current.code !== 'index-missing') return { ok: false, code: current.code, status: current.status };

  const encrypted = Boolean(passphrase);
  if (index?.encrypted && !passphrase) return { ok: false, code: 'passphrase-required' };
  if (index && !index.encrypted && encrypted) return { ok: false, code: 'encryption-mismatch' };

  let salt = null;
  let key = null;
  if (encrypted) {
    salt = index?.salt ? hexToBytes(index.salt) : randomBytes(SALT_LEN, crypto);
    try {
      key = await deriveKeyFromPassphrase(passphrase, salt, { crypto });
    } catch (error) {
      return { ok: false, code: error?.message || 'crypto-unavailable' };
    }
  }

  let previous = null;
  if (index?.latest) {
    const snapResult = await target.get(`${setBase}/${index.latest}`);
    if (snapResult?.ok && snapResult.bytes) {
      let raw = snapResult.bytes;
      if (index.encrypted) {
        try {
          raw = await decryptWithKey(raw, key, { crypto });
        } catch {
          return { ok: false, code: 'bad-passphrase' };
        }
      }
      previous = parseSnapshot(decode(raw));
    }
  }
  const prevMap = previousEntryMap(previous);

  const objects = { ...(index?.objects || {}) };
  const snapshotEntries = [];
  const totalBytes = entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
  let reused = 0;
  let deduped = 0;
  let uploaded = 0;
  let uploadedBytes = 0;

  for (const entry of entries) {
    if (signal?.aborted) return { ok: false, code: 'aborted' };
    const prev = prevMap.get(entry.path);
    let sha = '';
    if (shouldReuseEntry(prev, entry)) {
      sha = prev.sha256;
      reused += 1;
    } else {
      const bytes = await entry.read();
      sha = await sha256Hex(bytes, crypto);
      if (!sha) return { ok: false, code: 'crypto-unavailable' };
      if (!objects[sha]) {
        const payload = encrypted ? await encryptWithKey(bytes, key, salt, { crypto }) : bytes;
        const result = await target.put(`${setBase}/${objectName(sha)}`, payload, {
          contentType: 'application/octet-stream',
        });
        if (!result.ok) {
          return {
            ok: false,
            code: result.code || result.message || 'object-upload-failed',
            status: result.status,
          };
        }
        objects[sha] = { size: Number(entry.size) || bytes.length };
        uploaded += 1;
        uploadedBytes += payload.length;
      } else {
        deduped += 1;
      }
    }
    snapshotEntries.push({
      path: entry.path,
      sha256: sha,
      size: Number(entry.size) || 0,
      crc32: entry.crc32,
    });
    onProgress?.({
      phase: 'uploading',
      done: snapshotEntries.length,
      total: entries.length,
      reused,
      deduped,
      uploaded,
      uploadedBytes,
      totalBytes,
    });
  }

  if (!snapshotEntries.length) return { ok: false, code: 'empty-package' };

  let ts = timestampName();
  const used = new Set((index?.snapshots || []).map((s) => s.ts));
  if (used.has(ts)) {
    let n = 2;
    while (used.has(`${ts}-${n}`)) n += 1;
    ts = `${ts}-${n}`;
  }

  const snapshot = buildSnapshot({
    set: setName,
    ts,
    source: { kind: 'pack', name: sourceName },
    entries: snapshotEntries,
  });
  const plainSnapshot = jsonBytes(snapshot);
  const snapRel = snapshotFileName(ts, encrypted);
  const snapPayload = encrypted ? await encryptWithKey(plainSnapshot, key, salt, { crypto }) : plainSnapshot;
  const snapWritten = await target.put(`${setBase}/${snapRel}`, snapPayload, { contentType: 'application/json' });
  if (!snapWritten.ok) {
    return { ok: false, code: snapWritten.code || 'snapshot-upload-failed', status: snapWritten.status };
  }

  const keep = Math.max(1, Math.trunc(Number(retention) || 10));
  const mine = {
    ts,
    key: snapRel,
    entries: snapshotEntries.length,
    size: plainSnapshot.length,
    createdAt: new Date().toISOString(),
  };

  /* 修剪与索引提交必须同源（审计 §A.2 第 107 行的连带约束）：
     旧实现「先删文件、再写索引」，并发下另一个窗口可能刚把旧快照并回索引，
     于是索引重新指向一个已被删掉的文件。现在顺序反过来——
     先在带锁提交里算出「保留哪些快照」，提交成功后才删多余文件；
     删不掉的快照会**保留在索引里**（宁可多留一张，也不让索引指向不存在的快照）。 */
  let prunedKeys = [];
  const committed = await commitIndex({
    target,
    setBase,
    signal,
    buildNext: (fresh) => {
      const base = fresh || index || null;
      const merged = [...(base?.snapshots || [])];
      if (!merged.some((s) => s.key === snapRel)) merged.push(mine);
      const sorted = merged.sort(compareSnapshotsByTs);
      prunedKeys = sorted.length > keep ? sorted.slice(0, sorted.length - keep).map((s) => s.key) : [];
      const kept = sorted.slice(Math.max(0, sorted.length - keep));
      return buildIndex({
        set: base?.set || setName,
        encrypted: base?.encrypted ?? encrypted,
        salt: base?.salt || (encrypted ? bytesToHex(salt) : ''),
        // 合并时保留并发窗口里新增的对象与加密事实，避免互相抹掉。
        objects: { ...(base?.objects || {}), ...objects },
        snapshots: kept,
        latest: snapRel,
      });
    },
  });
  if (!committed.ok) {
    return {
      ok: false,
      code: committed.code || 'index-upload-failed',
      status: committed.status,
      message: committed.message,
      conflicts: committed.conflicts,
    };
  }

  // 索引已经不再引用这些快照，现在删文件才是安全的。
  const pruned = [];
  for (const key of prunedKeys) {
    if (key === snapRel) continue;
    const removed = await target.remove(`${setBase}/${key}`);
    if (removed?.ok || Number(removed?.status) === 404) pruned.push(key);
  }

  onProgress?.({
    phase: 'done',
    done: entries.length,
    total: entries.length,
    reused,
    deduped,
    uploaded,
    uploadedBytes,
    totalBytes,
  });

  return {
    ok: true,
    encrypted,
    snapshotKey: snapRel,
    snapshotTs: ts,
    entries: snapshotEntries.length,
    uploaded,
    deduped,
    reused,
    uploadedBytes,
    totalBytes,
    pruned,
  };
}

/**
 * 从快照重建一个 ZIP。
 * 任意快照都能独立恢复：它自带全部条目清单，不需要按顺序应用补丁。
 */
export async function restoreBackupSet({
  target,
  setBase,
  snapshotKey = '',
  passphrase = '',
  onProgress,
  signal,
  crypto = globalThis.crypto,
} = {}) {  if (!target?.ready) return { ok: false, code: 'not-configured' };
  const current = await readIndex(target, setBase);
  if (!current.ok) return { ok: false, code: current.code, status: current.status };
  const index = current.index;

  const encrypted = Boolean(index.encrypted);
  if (encrypted && !passphrase) return { ok: false, code: 'passphrase-required' };
  let key = null;
  if (encrypted) {
    try {
      key = await deriveKeyFromPassphrase(passphrase, hexToBytes(index.salt), { crypto });
    } catch {
      return { ok: false, code: 'bad-passphrase' };
    }
  }

  const rel = String(snapshotKey || '').startsWith(`${setBase}/`)
    ? String(snapshotKey).slice(setBase.length + 1)
    : String(snapshotKey || index.latest);
  if (!rel) return { ok: false, code: 'snapshot-missing' };

  const snapResult = await target.get(`${setBase}/${rel}`);
  if (!snapResult?.ok || !snapResult.bytes) {
    return { ok: false, code: 'snapshot-missing', status: snapResult?.status };
  }
  let raw = snapResult.bytes;
  if (encrypted) {
    try {
      raw = await decryptWithKey(raw, key, { crypto });
    } catch {
      return { ok: false, code: 'bad-passphrase' };
    }
  }
  const snapshot = parseSnapshot(decode(raw));
  if (!snapshot) return { ok: false, code: 'snapshot-corrupt' };

  const writer = await zipIo.createWriter();
  let done = 0;
  // 单一收口：任何一条退出路径（中止 / 对象缺失 / 错口令 / 摘要不符 / target.get 抛错 /
  // writer.add 抛错）都必须 abort writer，否则 zip 底层流与临时资源泄漏，
  // 后续恢复会共享一个半开的 writer。`closed` 标记保证成功路径不会被 finally 二次 abort。
  let closed = false;
  const abortWriter = async () => {
    if (closed) return;
    closed = true;
    try { await writer.abort?.(); } catch { /* 已关闭则忽略 */ }
  };
  try {
    for (const entry of snapshot.entries) {
      if (signal?.aborted) {
        await abortWriter();
        return { ok: false, code: 'aborted' };
      }
      const objectResult = await target.get(`${setBase}/${objectName(entry.sha256)}`);
      if (!objectResult?.ok || !objectResult.bytes) {
        await abortWriter();
        return { ok: false, code: 'object-missing', path: entry.path, status: objectResult?.status };
      }
      let bytes = objectResult.bytes;
      if (encrypted) {
        try {
          bytes = await decryptWithKey(bytes, key, { crypto });
        } catch {
          await abortWriter();
          return { ok: false, code: 'bad-passphrase', path: entry.path };
        }
      }
      const actual = await sha256Hex(bytes, crypto);
      if (actual && entry.sha256 && actual !== entry.sha256) {
        await abortWriter();
        return { ok: false, code: 'sha256-mismatch', path: entry.path };
      }
      await writer.add(entry.path, bytes);
      done += 1;
      onProgress?.({ phase: 'restoring', done, total: snapshot.entries.length, path: entry.path });
    }

    const dest = await writer.close();
    closed = true;
    const blob = dest && typeof dest.getData === 'function' ? await dest.getData() : dest;
    return {
      ok: true,
      blob,
      name: `${safeSegment(snapshot.set || 'backup', 'backup')}-${snapshot.ts || 'snapshot'}.zip`,
      entries: snapshot.entries.length,
      set: snapshot.set,
      ts: snapshot.ts,
    };
  } finally {
    // 兜底：上面任何 return 之外的异常（网络中断、内存不足、writer.add 内部错误）
    // 同样必须释放 writer。
    await abortWriter();
  }
}

/**
 * 删除一张快照；共享对象不动（其它快照仍引用它们）。
 *
 * 并发语义（2026-12-06 补齐）：索引写入走 `commitIndex` 的 ETag 乐观锁，
 * 不再裸 PUT —— 否则「A 窗口删快照」与「B 窗口新建快照」会互相覆盖索引，
 * 被覆盖的那张快照对象还在但再也列不出来。删除顺序也反过来：
 * **先带锁提交索引，提交成功后才删快照文件**，避免索引短暂指向已删对象。
 */
export async function removeSnapshotFromSet({ target, setBase, snapshotKey = '' } = {}) {
  if (!target?.ready) return { ok: false, code: 'not-configured' };
  const current = await readIndex(target, setBase);
  if (!current.ok) return { ok: false, code: current.code };
  const index = current.index;
  const rel = String(snapshotKey || '').startsWith(`${setBase}/`)
    ? String(snapshotKey).slice(setBase.length + 1)
    : String(snapshotKey || '');
  // 早期拒绝：目标快照本来就不在索引里，无需进入重试循环。
  if (!index.snapshots.some((s) => s.key === rel)) return { ok: false, code: 'snapshot-not-found' };

  let removedKey = '';
  const committed = await commitIndex({
    target,
    setBase,
    // 每次冲突重试都用**最新**索引重建：只剔除目标快照，其余快照（含他窗口新写入的）原样保留。
    buildNext: (fresh) => {
      const base = fresh || index;
      const snapshots = base.snapshots.filter((s) => s.key !== rel);
      removedKey = rel;
      return buildIndex({
        set: base.set,
        encrypted: base.encrypted,
        salt: base.salt,
        objects: base.objects,
        snapshots,
        latest: base.latest === rel ? (snapshots[snapshots.length - 1]?.key || '') : base.latest,
      });
    },
  });
  if (!committed.ok) return committed;
  // 重试期间他窗口可能已把该快照重新登记，此时不动文件，只回明确原因。
  if (!removedKey) return { ok: false, code: 'snapshot-not-found' };

  const removed = await target.remove(`${setBase}/${rel}`);
  if (!removed?.ok && removed?.status !== 404) {
    return { ok: false, code: removed?.code || 'remove-failed', status: removed?.status, indexCommitted: true };
  }
  return { ok: true, conflicts: committed.conflicts, locked: committed.locked };
}

/** 读取一个备份集的索引（刷新列表用）。 */
export async function readBackupSet({ target, setBase } = {}) {
  if (!target?.ready) return { ok: false, code: 'not-configured' };
  return readIndex(target, setBase);
}

export async function readSetRegistry({ target, prefix = '' } = {}) {
  if (!target?.ready) return { ok: false, code: 'not-configured' };
  const key = prefix ? `${prefix}/${REGISTRY_FILE}` : REGISTRY_FILE;
  const result = await target.get(key);
  if (!result?.ok) {
    if (result?.status === 404) return { ok: true, sets: [] };
    return { ok: false, code: 'registry-unreadable', status: result?.status };
  }
  try {
    const parsed = JSON.parse(decode(result.bytes));
    const sets = (Array.isArray(parsed?.sets) ? parsed.sets : []).filter((s) => s && s.name);
    return { ok: true, sets };
  } catch {
    return { ok: false, code: 'registry-corrupt' };
  }
}

/**
 * 读登记表并保留「读不到」的原因码，供带锁提交区分「首次创建」与真失败。
 *
 * 与 `readSetRegistry` 的区别：那边把 404 归一成 `{ok:true, sets:[]}`（UI 直接渲染，
 * 不关心是不是首次）；锁内核必须知道「对象不存在」还是「对象存在但读坏了」，
 * 否则会把 `registry-corrupt` 当空表覆盖掉用户已有登记。
 */
async function readRegistryRaw(target, key) {
  const result = await target.get(key);
  if (!result?.ok) {
    if (Number(result?.status) === 404) return { ok: false, code: 'index-missing', status: 404 };
    return { ok: false, code: 'registry-unreadable', status: result?.status };
  }
  try {
    const parsed = JSON.parse(decode(result.bytes));
    const sets = (Array.isArray(parsed?.sets) ? parsed.sets : []).filter((s) => s && s.name);
    return { ok: true, value: { schema: 1, sets } };
  } catch {
    return { ok: false, code: 'registry-corrupt' };
  }
}

/**
 * 备份成功后更新备份集登记表。
 *
 * 并发保护（2026-12-06）：此前这里是**裸 PUT**——两个窗口各登记一个 set，
 * 后写会静默抹掉前者 ⇒ 该 set 从登记表里消失。现改为复用 `commitWithLock`
 * （与 `index.json` 同一把锁语义、同一 412/409 重试、同一 `index-conflict` 文案），
 * 本函数只注入自己的 key 与「合并单个 set 登记」的纯函数，不再自带重试逻辑（G-25）。
 *
 * 合并口径：把本次 set 覆盖进最新读到的登记表，其它 set 原样保留；按名稳定排序。
 */
export async function updateSetRegistry({
  target,
  prefix = '',
  setName,
  latest = '',
  snapshotCount = 0,
  signal = null,
} = {}) {
  if (!target?.ready) return { ok: false, code: 'not-configured' };
  if (!setName) return { ok: false, code: 'set-name-required' };
  const setsDir = prefix ? `${prefix}/sets` : 'sets';
  await ensurePath(target, setsDir);
  const key = prefix ? `${prefix}/${REGISTRY_FILE}` : REGISTRY_FILE;

  const out = await commitWithLock({
    target,
    key,
    signal,
    readCurrent: () => readRegistryRaw(target, key),
    buildNext: (fresh) => {
      const sets = [...(fresh?.sets || [])].filter((s) => s.name !== setName);
      sets.push({
        name: setName,
        latest,
        snapshots: Math.max(0, Math.trunc(Number(snapshotCount) || 0)),
        updatedAt: new Date().toISOString(),
      });
      sets.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return { schema: 1, sets };
    },
    uploadFailureCode: 'registry-upload-failed',
  });
  if (!out.ok) return out;
  // 薄适配：登记表的对外契约只有 `{ok, sets}`（调用方 index.js 只看 ok/code）。
  return { ok: true, sets: out.value.sets, conflicts: out.conflicts, locked: out.locked };
}
