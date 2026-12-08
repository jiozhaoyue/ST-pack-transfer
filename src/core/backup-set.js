/**
 * 内容寻址备份集（纯逻辑）
 *
 * 形态（用户 2026-11-09 裁定 D-8）：
 *   sets/<set>/index.json           对象总账，只增不改
 *   sets/<set>/objects/<sha256>     条目内容，按内容寻址、跨快照共享
 *   sets/<set>/snapshots/<ts>.json  每版**完整**清单（含当时全部条目）
 *
 * 关键性质：
 * - 快照清单是完整的 ⇒ 任意一张都能独立恢复，不依赖快照顺序，没有差量链；
 * - 对象按 sha256 共享 ⇒ 同一文件只存一份，第二次备份只传新增/修改；
 * - 本模块只做纯逻辑与 ZIP 读取，网络与加密在 `src/app/backup-set-runner.js`。
 *
 * 分层约束：`src/core/`，禁止 DOM / fetch / 平台判断。
 */

import { zipIo } from './zip-io.js';
/* JSON 容错解析唯一真源（剥 BOM、失败返回 null）。 */
import { parseJsonSafe } from './codec-utils.js';

export const BACKUP_INDEX_SCHEMA = 1;
export const BACKUP_SNAPSHOT_SCHEMA = 1;

/** `2026-11-09 18:30:00` → `20261109-183000`（文件名安全、可按字典序排时间）。 */
export function timestampName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** 路径段清洗：去掉斜杠、冒号、引号、空白等文件名非法字符。 */
export function safeSegment(text, fallback = 'pack') {
  const cleaned = String(text || '')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

/** 增量补丁包的清单条目名（与 `delta.js` 写入名同源，不得改名）。 */
export const DELTA_MANIFEST_ENTRY = '_delta_manifest.json';

/**
 * 是否为增量补丁包文件名（`.delta.zip` / 名字含 `.delta.` 段）。
 *
 * 为什么必须有它（审计 §C.3 链路陷阱 5）：`set` 模式的语义是「快照清单列出该版**全部**
 * 条目，任意快照都能独立恢复」。补丁包只含变更项，一旦被当作完整快照上传，云端会出现
 * 一张「看起来完整、实际只有几个文件」的快照，恢复时目标端被**部分覆盖**——每一步都
 * 显示成功，是最隐蔽的数据损坏路径。
 *
 * 大小写不敏感；`.delta.` 段允许出现在中间（`pack.delta.zip`、`pack.DELTA.2026.zip`）。
 * @param {unknown} name
 * @returns {boolean}
 */
export function isDeltaArchiveName(name) {
  const text = String(name ?? '').trim();
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.endsWith('.delta.zip')) return true;
  // 只认 `.delta.` 段与 `.delta.zip` 后缀：`Delta-AI-Pack.zip` 这类正常包名不得误杀
  //（真补丁包另有 `_delta_manifest.json` 内容证据兜底，见 assertSnapshotSourceSafe）。
  return lower.includes('.delta.');
}

/**
 * 完整快照来源守卫：增量补丁**不得**进入「完整 set 快照」语义。
 *
 * 判定只看事实，不猜：显式 `isDelta === true` 或文件名命中增量特征，任一成立即拒绝。
 * 调用方命中后必须**直接失败返回**（不写 index.json、不建 snapshot、不传 object），
 * 禁止降级为「警告后继续」。`full` / `plain` 模式可正常上传补丁，不受此守卫约束。
 *
 * @param {{name?:string, isDelta?:boolean, entries?:Array<{path?:string}>}} source
 * @returns {{ok:true} | {ok:false, code:'delta-not-allowed', message:string, name:string}}
 */
export function assertSnapshotSourceSafe(source = {}) {
  const name = String(source?.name ?? '');
  const explicitDelta = source?.isDelta === true;
  // 退一步也认内容证据：补丁包内必带 `_delta_manifest.json`（名字被改也躲不掉）。
  const entries = Array.isArray(source?.entries) ? source.entries : null;
  const hasDeltaManifest = Boolean(entries?.some?.(
    (entry) => String(entry?.path ?? '').toLowerCase() === DELTA_MANIFEST_ENTRY,
  ));
  if (explicitDelta || hasDeltaManifest || isDeltaArchiveName(name)) {
    return {
      ok: false,
      code: 'delta-not-allowed',
      message: '增量补丁不能作为完整快照上传',
      name,
    };
  }
  return { ok: true };
}

/** 相对 setBase 的快照 key；加密时追加 `.spt` 后缀。 */
export function snapshotFileName(ts, encrypted = false) {
  return `snapshots/${ts}.json${encrypted ? '.spt' : ''}`;
}

/** 相对 setBase 的对象 key。 */
export function objectName(sha256) {
  return `objects/${String(sha256 || '').toLowerCase()}`;
}

export function buildIndex({
  set,
  encrypted = false,
  salt = '',
  objects = {},
  snapshots = [],
  latest = '',
}) {
  return {
    schema: BACKUP_INDEX_SCHEMA,
    set: String(set || ''),
    encrypted: Boolean(encrypted),
    salt: String(salt || ''),
    objects: { ...objects },
    snapshots: (Array.isArray(snapshots) ? snapshots : []).map((s) => ({
      ts: String(s.ts || ''),
      key: String(s.key || ''),
      entries: Math.max(0, Math.trunc(Number(s.entries) || 0)),
      size: Math.max(0, Math.trunc(Number(s.size) || 0)),
      createdAt: String(s.createdAt || ''),
    })),
    latest: String(latest || ''),
    updatedAt: new Date().toISOString(),
  };
}

export function parseIndex(raw) {
  const obj = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!obj || typeof obj !== 'object' || obj.schema !== BACKUP_INDEX_SCHEMA) return null;

  const objects = {};
  for (const [sha, value] of Object.entries(obj.objects || {})) {
    if (!/^[0-9a-f]{64}$/i.test(sha)) continue;
    objects[sha.toLowerCase()] = {
      size: Math.max(0, Math.trunc(Number(value?.size) || 0)),
    };
  }

  const snapshots = (Array.isArray(obj.snapshots) ? obj.snapshots : [])
    .filter((s) => s && typeof s.key === 'string' && s.key)
    .map((s) => ({
      ts: String(s.ts || ''),
      key: String(s.key || ''),
      entries: Math.max(0, Math.trunc(Number(s.entries) || 0)),
      size: Math.max(0, Math.trunc(Number(s.size) || 0)),
      createdAt: String(s.createdAt || ''),
    }));

  return {
    schema: BACKUP_INDEX_SCHEMA,
    set: String(obj.set || ''),
    encrypted: Boolean(obj.encrypted),
    salt: String(obj.salt || ''),
    objects,
    snapshots,
    latest: String(obj.latest || ''),
    updatedAt: String(obj.updatedAt || ''),
  };
}

/**
 * 构造快照清单。
 *
 * 快照的语义是「该版**全部**条目」（任意一张都能独立恢复），因此这里对增量补丁
 * 是**硬拒绝**：命中即抛 `delta-not-allowed`，绝不生成一张「看起来完整」的清单。
 * 允许「只含变更项」的清单存在，等于给恢复侧埋一个静默部分覆盖的坑。
 */
export function buildSnapshot({ set, ts, source = {}, entries = [] }) {
  const guard = assertSnapshotSourceSafe({
    name: source?.name,
    isDelta: source?.isDelta === true,
    entries,
  });
  if (!guard.ok) {
    const error = new Error(guard.message);
    error.code = guard.code;
    throw error;
  }
  return {
    schema: BACKUP_SNAPSHOT_SCHEMA,
    set: String(set || ''),
    ts: String(ts || ''),
    source: {
      kind: String(source.kind || 'pack'),
      name: String(source.name || ''),
    },
    entries: (Array.isArray(entries) ? entries : []).map((entry) => ({
      path: String(entry.path || ''),
      sha256: String(entry.sha256 || '').toLowerCase(),
      size: Math.max(0, Math.trunc(Number(entry.size) || 0)),
      crc32: entry.crc32 == null ? null : Number(entry.crc32),
    })),
    createdAt: new Date().toISOString(),
  };
}

export function parseSnapshot(raw) {
  const obj = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!obj || typeof obj !== 'object' || obj.schema !== BACKUP_SNAPSHOT_SCHEMA) return null;
  if (!Array.isArray(obj.entries)) return null;

  // 快照是恢复的唯一依据：任一条目形状不对就整体拒绝，绝不静默丢条目。
  const entries = [];
  for (const entry of obj.entries) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) return null;
    if (!/^[0-9a-f]{64}$/i.test(String(entry.sha256 || ''))) return null;
    entries.push({
      path: String(entry.path),
      sha256: String(entry.sha256).toLowerCase(),
      size: Math.max(0, Math.trunc(Number(entry.size) || 0)),
      crc32: entry.crc32 == null ? null : Number(entry.crc32),
    });
  }
  if (!entries.length) return null;

  return {
    schema: BACKUP_SNAPSHOT_SCHEMA,
    set: String(obj.set || ''),
    ts: String(obj.ts || ''),
    source: {
      kind: String(obj.source?.kind || 'pack'),
      name: String(obj.source?.name || ''),
    },
    entries,
    createdAt: String(obj.createdAt || ''),
  };
}

/**
 * 打开一个 ZIP，返回条目会话。
 *
 * 传入 `sourceName` 时先过完整快照守卫：若它是增量补丁 ⇒ 抛 `delta-not-allowed`
 * （错误对象带 `code` 字段）。这是「上传入口最前面」的第三道闸（前面两道在
 * `uploadBackupSet` 与调用方），作用是让**任何**先开包再上传的路径都躲不掉。
 *
 * ⚠️ `read()` 依赖 reader 仍打开：调用方用完必须 `close()`，且不要在 close 后再读。
 * @param {Blob|File|string} blob
 * @param {{sourceName?:string, isDelta?:boolean, enforceCompleteSnapshot?:boolean}} [options]
 */
export async function openEntrySession(blob, {
  sourceName = '',
  isDelta = false,
  enforceCompleteSnapshot = false,
} = {}) {
  if (enforceCompleteSnapshot) {
    const guard = assertSnapshotSourceSafe({ name: sourceName, isDelta });
    if (!guard.ok) {
      const error = new Error(guard.message);
      error.code = guard.code;
      error.name = sourceName;
      throw error;
    }
  }
  const reader = await zipIo.openReader(blob);
  const entries = [];
  try {
    for await (const entry of reader.entries()) {
      entries.push({
        path: entry.fileName,
        size: Number(entry.uncompressedSize) || 0,
        crc32: entry.crc32 ?? null,
        read: () => entry.read(),
      });
    }
  } catch (error) {
    await reader.close();
    throw error;
  }
  return {
    entries,
    close: () => reader.close(),
  };
}

/** 上一版快照 → `path → entry`。 */
export function previousEntryMap(snapshot) {
  const map = new Map();
  for (const entry of snapshot?.entries || []) map.set(entry.path, entry);
  return map;
}

/**
 * 能否直接复用上一版的内容哈希：必须 path/size/crc32 三者全等。
 * crc32 缺失时**不跳**（宁可重读重算，不假去重）。
 */
export function shouldReuseEntry(prev, entry) {
  if (!prev?.sha256) return false;
  if (Number(prev.size) !== Number(entry?.size)) return false;
  if (prev.crc32 == null || entry?.crc32 == null) return false;
  return Number(prev.crc32) === Number(entry.crc32);
}

/** JSON 容错解析：**实现唯一真源在 `codec-utils.parseJsonSafe`**（剥 BOM、失败返回 null）。 */
const safeJson = (text) => parseJsonSafe(text);
