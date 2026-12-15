/**
 * PT（PureTavern）官方原生归档 → hub（ST 摊平用户目录）重建。
 *
 * 背景（`10-01` R-11 / `D-23`）：PT 原生归档把数据存成**内部模块模型**
 * `modules/<moduleId>/{records,blobs}/<collection>/<id>.{json,bin}`（见 PT 源码
 * `apps/web/src/features/import-export/application/archive-participant-registry.ts`
 * 的 `archivePath()` 与 `domain/archive.ts`），**不是用户目录路径**。转换到
 * ST/L/TT 布局必须按模块语义**反向重建**用户目录文件。
 *
 * 映射的权威证据是 PT 自己的迁移导入器
 * `features/import-export/tauri-tavern/application/tauri-tavern-import.ts`
 * （ST/TT 文件 → PT 记录/blob），本模块实现其**逆映射**。逐条证据见本仓
 * `.trellis/spec/guides/tavern-datapack-formats.md` §「PT 原生归档重建」。
 *
 * 硬约束（`10-01/design.md` §1、`L1-MR-6`）：本模块**不得**依赖 DOM / `window` /
 * `fetch` / `src/ui/**`，须能在 Node/Vitest 直接运行；IO 只经注入的 `io` 适配器
 * （契约 `{ openReader }`）。
 */

import { sha256Hex as sha256HexShared, parseJsonSafe, encodeJson as encodeJsonShared } from './codec-utils.js';

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });
const TEXT_ENCODER = new TextEncoder();

export const PT_ARCHIVE_FORMAT = 'pure-tavern-archive';
export const PT_ARCHIVE_SCHEMA_VERSION = 1;

/** PT 归档 manifest 固定文件名。 */
export const PT_MANIFEST_PATH = 'manifest.json';

/** PT 预设类型 → ST 预设目录（与 PT `tauri-tavern-format.ts` 的 `PRESET_DIRECTORIES` 同源）。 */
export const PT_PRESET_DIRECTORIES = Object.freeze({
  kobold: 'KoboldAI Settings',
  novel: 'NovelAI Settings',
  openai: 'OpenAI Settings',
  textgenerationwebui: 'TextGen Settings',
  instruct: 'instruct',
  context: 'context',
  sysprompt: 'sysprompt',
  reasoning: 'reasoning',
  theme: 'themes',
  'moving-ui': 'movingUI',
  'quick-reply': 'QuickReplies',
});

/** PT 资源集合 → ST 目录前缀（不含前导斜杠；与 PT `ASSET_DIRECTORIES` 同源）。 */
export const PT_ASSET_DIRECTORIES = Object.freeze({
  backgrounds: 'backgrounds',
  'user-avatars': 'User Avatars',
  'user-images': 'user/images',
  attachments: 'user/files',
  library: 'assets',
  sprites: 'characters',
});

/** PT 扩展包在 PT 内的 legacyPath 前缀（`data-tree.ts` 的 `EXTENSION_PACKAGE_PATH_PREFIX`）。 */
const EXTENSION_PACKAGE_PREFIX = '/scripts/extensions/third-party/';

/** 归档条目路径：`modules/<moduleId>/<records|blobs>/<collection>/<id>.<json|bin>`。 */
const PT_ENTRY_RE = /^modules\/([^/]+)\/(records|blobs)\/([^/]+)\/([^/]+)\.(json|bin)$/;

/**
 * 未能语义重建的 PT 私有条目落点前缀（hub 视角）。
 *
 * 存在原因（2026-12-06 审计 B-1 实证，最高危静默丢失点）：
 * 旧实现只重建 7 类 module（characters / world-books / presets / settings /
 * secrets / stats / chats+sessions），其余 module 的记录与 blob 全部 `entry.skip()`。
 * `warn()` 虽已接入 `report.warnings`，但产物不变、不给恢复路径、报告面板默认收起
 * ⇒ 事实等价静默丢数据。用户看到「转换成功」，实际少了整块内容。
 *
 * 现在改为**旁路保留**：把原始归档条目按原路径落到 `_pt_private/<原路径>`，
 * 目标宿主不消费它，但字节一个不丢，且 `report` 里能点名。这是
 * 「宁可多带一个宿主不认识的目录，也绝不静默丢」的取舍（与 `_compat/` 同思路）。
 */
export const PT_PRIVATE_PREFIX = '_pt_private/';

/** 已知会被语义重建的 module（其余一律走旁路）。 */
const REBUILT_MODULES = Object.freeze(new Set([
  'characters', 'world-books', 'presets', 'settings', 'secrets', 'stats', 'chats', 'assets',
]));

const HEX64_RE = /^[a-f0-9]{64}$/i;

export class PtArchiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PtArchiveError';
    this.code = code;
  }
}

function decodeComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** BOM 安全 JSON 解析（唯一真源：`codec-utils.js`；此处保留函数名以免改动全部调用点）。 */
function parseJsonBytes(bytes) {
  return parseJsonSafe(bytes);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 4 空格缩进 + 尾随换行：与 PT `encodeJson` 及 ST 自身写盘一致。
 *
 * 走契约模块 `encodeJsonShared`（BOM 安全 / 统一序列化），再补 PT 要求的尾随换行。
 * 保留本函数名与 4 空格语义，产物字节与改造前逐字节一致。
 */
function encodeJson(value) {
  const body = encodeJsonShared(value, 4);
  const out = new Uint8Array(body.byteLength + 1);
  out.set(body, 0);
  out[body.byteLength] = 0x0a; // '\n'
  return out;
}

/**
 * 归档条目路径安全校验（复刻 PT `assertArchivePath`）：拒绝绝对路径、盘符、
 * 反斜杠、`.` / `..` / 空段与控制字符——这些来自用户文件系统，不得变成路径。
 */
export function assertSafeArchivePath(archivePath, maxLength = 500) {
  const fail = (msg) => {
    throw new PtArchiveError('unsafe-path', msg);
  };
  if (!archivePath || archivePath.length > maxLength) fail(`不安全或过长的归档路径: ${archivePath}`);
  if (archivePath.includes('\\') || archivePath.startsWith('/') || /^[a-z]:/iu.test(archivePath)) {
    fail(`归档路径含绝对/盘符形式: ${archivePath}`);
  }
  for (const segment of archivePath.split('/')) {
    if (!segment || segment === '.' || segment === '..') fail(`归档路径含非法段: ${archivePath}`);
  }
  for (const ch of archivePath) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) fail(`归档路径含控制字符: ${archivePath}`);
  }
}

/**
 * 解析并校验 PT 原生归档 manifest。
 * @returns {object|null} 合法 PT manifest；不是 PT 归档（format 不符 / 非 JSON）时返回 `null`；
 *   format 相符但结构非法时抛 `PtArchiveError`。
 */
export function parsePtManifest(bytes) {
  const parsed = parseJsonBytes(bytes);
  if (!isPlainObject(parsed) || parsed.format !== PT_ARCHIVE_FORMAT) return null;
  if (parsed.schemaVersion !== PT_ARCHIVE_SCHEMA_VERSION) {
    throw new PtArchiveError(
      'unsupported-version',
      `不支持的 PT 归档版本: ${String(parsed.schemaVersion)}（本工具支持 ${PT_ARCHIVE_SCHEMA_VERSION}）`,
    );
  }
  if (!Array.isArray(parsed.modules) || !Array.isArray(parsed.files)) {
    throw new PtArchiveError('invalid-manifest', 'PT 归档 manifest 缺少 modules / files 数组');
  }
  for (const mod of parsed.modules) {
    if (!isPlainObject(mod) || typeof mod.moduleId !== 'string') {
      throw new PtArchiveError('invalid-manifest', 'PT 归档模块描述符无效');
    }
  }
  const seen = new Set();
  for (const file of parsed.files) {
    if (!isPlainObject(file)
      || typeof file.path !== 'string'
      || typeof file.moduleId !== 'string'
      || (file.kind !== 'record' && file.kind !== 'blob')
      || typeof file.sha256 !== 'string'
      || !HEX64_RE.test(file.sha256)) {
      throw new PtArchiveError('invalid-file', 'PT 归档文件描述符无效');
    }
    assertSafeArchivePath(file.path);
    const key = file.path.normalize('NFKC').toLowerCase();
    if (seen.has(key)) {
      throw new PtArchiveError('duplicate-path', `PT 归档含重复条目路径: ${file.path}`);
    }
    seen.add(key);
  }
  return parsed;
}

/**
 * 解析一个归档条目路径的模块坐标。
 * @returns {{moduleId:string, kind:'records'|'blobs', collection:string, id:string, ext:string}|null}
 */
export function classifyPtEntry(name) {
  const match = PT_ENTRY_RE.exec(name);
  if (!match) return null;
  return {
    moduleId: decodeComponent(match[1]),
    kind: match[2],
    collection: decodeComponent(match[3]),
    id: decodeComponent(match[4]),
    ext: match[5],
  };
}

/**
 * 条目 sha256（小写 hex）。
 *
 * 两个历史问题在本行合一修掉：
 * 1. **双倍内存**：旧实现 `bytes.slice()` 再取 `.buffer` —— 每个条目在摘要期间
 *    同时驻留「原字节 + 完整副本」。GB 级归档里这直接把峰值 RSS 翻倍，是
 *    「PT 大包导入 OOM」的直接成因。`codec-utils.sha256Hex` 优先零拷贝取视图，
 *    只有 WebCrypto 需要独立 ArrayBuffer 时（子视图情形）才复制，且复制的是
 *    **同一份**而不是两份。
 * 2. **非安全上下文崩溃**：手机走局域网 `http://192.168.x.x` 时
 *    `crypto.subtle` 为 `undefined`，旧实现直接 `TypeError`，PT 导入在第一步即失败。
 *    契约模块内置纯 JS SHA-256 降级，结果逐位一致（见 `test/core-contracts.test.js`）。
 */
async function sha256Hex(bytes) {
  return sha256HexShared(bytes);
}

function recordKey(moduleId, collection, id) {
  return `${moduleId}\u001f${collection}\u001f${id}`;
}

/**
 * 把一条 PT 资源记录（`assets/index`）解析成 hub 目标路径。
 * 扩展包（legacyPath 以 `/scripts/extensions/third-party/` 开头）落到 ST 第三方扩展布局。
 */
function assetHubPath(record) {
  const legacyPath = typeof record?.legacyPath === 'string' ? record.legacyPath : '';
  if (!legacyPath) return null;
  const withoutRoot = legacyPath.replace(/^\/+/, '');
  if (legacyPath.startsWith(EXTENSION_PACKAGE_PREFIX)) {
    const rest = legacyPath.slice(EXTENSION_PACKAGE_PREFIX.length);
    return `extensions/third-party/${rest}`;
  }
  if (!withoutRoot) return null;
  return withoutRoot;
}

/**
 * 读取 PT 原生归档并**重建 hub 条目**（ST 摊平用户目录视角）。
 *
 * 两趟读取（zip 读游标不可倒回）：
 *   1) 先读**记录**（JSON，体量小）——它是重建其它一切所需的语义索引；
 *      其中体积可能较大的 `chats/messages` 只登记、不驻留，留到第二趟按需读；
 *   2) 再读**大块**（blob 与 `messages`），逐条 `read()` 后立即 yield ⇒ 峰值 ≈ 单条目。
 *
 * @param {object} params
 * @param {{openReader: function}} params.io IO 适配器（只用到 openReader）
 * @param {Blob|File|string} params.sourcePath 源包
 * @param {(message:string)=>void} [params.onWarning] 警告回调（重建过程中的有损点 / 跳过项）
 * @param {boolean} [params.verifyIntegrity=true] 逐条目校验 sha256；不匹配即抛错（不产出残缺包）
 * @param {boolean} [params.readBlobs=true] 是否读取大块数据；dryRun 预览时可置 false
 * @returns {Promise<{entries: function(): AsyncGenerator, close: function(): Promise<void>,
 *   totalEntries:number, thirdPartyFolders:Set<string>, modules:object}>}
 */
export async function createPtNativeHubReader({
  io,
  sourcePath,
  onWarning,
  verifyIntegrity = true,
  readBlobs = true,
}) {
  if (!io || typeof io.openReader !== 'function') {
    throw new PtArchiveError('no-io', 'createPtNativeHubReader: 需要有效的 io 适配器');
  }
  const warn = typeof onWarning === 'function' ? onWarning : () => {};

  // ---- 第 1 趟：读记录（+ manifest），登记 blob / messages / 旁路 ----
  const records = new Map(); // key → { moduleId, collection, id, value }
  const blobRefs = new Map(); // 条目名 → { moduleId, collection, id }
  const messageRefs = new Map(); // 条目名 → { id }
  const hashByPath = new Map(); // 条目名 → 期望 sha256
  const thirdPartyFolders = new Set();
  /**
   * 旁路保留登记：条目名 → { hubName, kind }。
   *
   * 只登记**未能语义重建**的条目（未知 module / 无法定位 hub 路径的 blob /
   * 孤儿 messages）。第 2 趟按此逐条 `read()` 后落 `_pt_private/`，字节不丢。
   */
  const passthroughRefs = new Map();
  let manifest = null;

  /**
   * 第 1 趟读到的记录字节（条目名 → bytes），**只保留待校验的那些**。
   *
   * 为什么需要暂存（2026-12-05 审计：`manifest.json` 位于 ZIP **末尾**时前序
   * `records/` 全部跳过 SHA-256 校验）：
   * ZIP 条目顺序没有规范要求，PT 自己的写入器把 manifest 放在最后完全合法。
   * 而 `hashByPath` 是在 manifest 解析后由 `manifest.files` 填充的 —— 于是
   * 「先读到的记录」在 `assertEntryHash()` 里 `expected` 为 undefined，
   * 函数**直接 return**，一个字节都没校验。表现为「校验开关开着，却什么都没校验」，
   * 是安全与正确性双重静默失效。
   *
   * 现在顺序无关：manifest 之前读到的记录先把字节暂存（体量小：都是 JSON 记录，
   * 大块 blob / messages 本就留到第 2 趟），manifest 到手后统一补校验。
   * 暂存只为**本次**校验服务，校验完即清空引用，峰值不随归档增大。
   */
  const pendingRecordBytes = new Map();
  let manifestAfterRecordsSeen = false;

  {
    const reader = await io.openReader(sourcePath);
    try {
      for await (const entry of reader.entries()) {
        if (entry.isDirectory) {
          entry.skip();
          continue;
        }
        const name = entry.fileName;
        if (name === PT_MANIFEST_PATH) {
          manifest = parsePtManifest(await entry.read());
          if (manifest) {
            // 记录 / blob / messages 的期望哈希一次性载入，后续条目（无论前后）都能校验
            for (const file of manifest.files) hashByPath.set(file.path, file.sha256);
            // manifest 出现在记录之后 ⇒ 需要回头补校验
            if (pendingRecordBytes.size) manifestAfterRecordsSeen = true;
          }
          continue;
        }
        const info = classifyPtEntry(name);
        if (!info) {
          entry.skip();
          continue;
        }
        if (info.kind === 'blobs') {
          blobRefs.set(name, info);
          /* 未知 module 的 blob 找不到 hub 落点（`blobHubPath` 只认
             characters/assets 两类）：第 1 趟就登记旁路，让 `passthroughEntries()`
             与报告能点名，第 2 趟按登记原样落 `_pt_private/`。 */
          if (!REBUILT_MODULES.has(info.moduleId)) {
            passthroughRefs.set(name, { hubName: `${PT_PRIVATE_PREFIX}${name}`, kind: 'blob' });
          }
          entry.skip();
          continue;
        }
        // records
        if (info.moduleId === 'chats' && info.collection === 'messages') {
          messageRefs.set(name, info);
          entry.skip();
          continue;
        }
        /* 未知 module 的记录：第 1 趟照常解析（它可能是其它记录的外键），
           同时登记旁路，第 2 趟原样落 `_pt_private/` —— 绝不静默丢。 */
        if (!REBUILT_MODULES.has(info.moduleId)) {
          passthroughRefs.set(name, { hubName: `${PT_PRIVATE_PREFIX}${name}`, kind: 'record' });
        }
        const bytes = await entry.read();
        if (verifyIntegrity) {
          if (manifest) {
            await assertEntryHash(name, bytes, manifest, hashByPath);
          } else {
            // manifest 还没到：先暂存字节，待其出现后补校验（不跳过、不放过）
            pendingRecordBytes.set(name, bytes);
          }
        }
        records.set(recordKey(info.moduleId, info.collection, info.id), { ...info, value: parseJsonBytes(bytes) });
      }
    } finally {
      await reader.close();
    }
  }

  if (!manifest) {
    throw new PtArchiveError('missing-manifest', 'PT 原生归档缺少 manifest.json');
  }

  /**
   * 补校验（`manifest.json` 位于记录之后时才会执行）。
   *
   * 严格性：manifest 里声明了的记录条目，若其字节此前未被校验，现在必须逐一校验。
   * 校验不过即抛 `hash-mismatch` —— 与「manifest 在前」的路径结论**完全一致**，
   * 不因 ZIP 条目顺序而放松。未被 manifest 声明的条目（不属于 PT 归档语义）保持原行为。
   */
  if (manifestAfterRecordsSeen && verifyIntegrity) {
    for (const [name, bytes] of pendingRecordBytes) {
      await assertEntryHash(name, bytes, manifest, hashByPath);
    }
  }
  pendingRecordBytes.clear();
  // 记录 blob / messages 的期望哈希（第 1 趟只读了记录，这两类留到第 2 趟校验）。
  // 上面已随 manifest 解析统一载入，此处仅对「manifest 在前」的历史路径做幂等补全。
  for (const file of manifest.files) {
    if (file.kind === 'blob' || file.path.includes('/messages/')) {
      hashByPath.set(file.path, file.sha256);
    }
  }

  const getRecord = (moduleId, collection, id) => records.get(recordKey(moduleId, collection, id))?.value;

  // ---- 由记录重建 hub 条目（不含 chats：它需要 messages，留到第 2 趟） ----
  const recordEntries = [];

  // characters：avatars blob 即带卡 PNG，1:1 落到 characters/<avatarFile>；cards 记录仅作旁证。
  for (const [, rec] of records) {
    if (rec.moduleId === 'characters' && rec.collection === 'cards') {
      const card = rec.value;
      if (isPlainObject(card) && typeof card.avatarFile === 'string') {
        // 记录里有卡但对应 avatar blob 缺失时，如实登记（避免静默丢角色）。
        const blobName = `modules/characters/blobs/avatars/${encodeURIComponent(card.avatarFile)}.bin`;
        if (!blobRefs.has(blobName)) {
          warn(`角色「${card.avatarFile}」只有卡片记录、缺少头像 blob，无法重建为 PNG，已跳过`);
        }
      }
    }
  }

  // world-books：books.document → worlds/<legacyFileId>.json
  for (const [, rec] of records) {
    if (rec.moduleId === 'world-books' && rec.collection === 'books') {
      const book = rec.value;
      const legacyFileId = typeof book?.legacyFileId === 'string' && book.legacyFileId
        ? book.legacyFileId
        : null;
      if (!legacyFileId || !isPlainObject(book.document)) {
        warn('世界书条目缺少 legacyFileId 或 document，已跳过');
        continue;
      }
      recordEntries.push({ name: `worlds/${legacyFileId}.json`, data: encodeJson(book.document) });
    }
  }

  // presets：documents → <ST 预设目录>/<name>.json
  for (const [, rec] of records) {
    if (rec.moduleId === 'presets' && rec.collection === 'documents') {
      const doc = rec.value;
      const dir = PT_PRESET_DIRECTORIES[doc?.type];
      const name = typeof doc?.name === 'string' ? doc.name : '';
      if (!dir || !name) {
        warn(`预设「${doc?.type ?? '?'}/${name || '?'}」类型或名字无法识别，已跳过`);
        continue;
      }
      recordEntries.push({ name: `${dir}/${name}.json`, data: encodeJson(doc.value) });
    }
  }

  // settings / secrets / stats 单例
  for (const [, rec] of records) {
    if (rec.collection !== 'documents' && rec.collection !== 'store') continue;
    if (rec.moduleId === 'settings' && rec.collection === 'documents' && rec.id === 'current') {
      recordEntries.push({ name: 'settings.json', data: encodeJson(rec.value) });
    } else if (rec.moduleId === 'secrets' && rec.collection === 'store' && rec.id === 'current') {
      recordEntries.push({ name: 'secrets.json', data: encodeJson(rec.value?.secrets ?? {}) });
    } else if (rec.moduleId === 'stats' && rec.collection === 'documents' && rec.id === 'current') {
      recordEntries.push({ name: 'stats.json', data: encodeJson(rec.value) });
    }
  }

  // image-metadata.json：背景分组 + 每图元数据（ST 用它做背景管理器分组）
  const imageMetadata = buildImageMetadata(records);
  if (imageMetadata) recordEntries.push({ name: 'image-metadata.json', data: encodeJson(imageMetadata) });

  // 统计第三方扩展目录名（供 PT 目标迁移时判重），来自扩展包资源记录
  for (const [, rec] of records) {
    if (rec.moduleId !== 'assets' || rec.collection !== 'index') continue;
    const legacyPath = typeof rec.value?.legacyPath === 'string' ? rec.value.legacyPath : '';
    if (legacyPath.startsWith(EXTENSION_PACKAGE_PREFIX)) {
      const rest = legacyPath.slice(EXTENSION_PACKAGE_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash > 0) thirdPartyFolders.add(rest.slice(0, slash));
    }
  }

  const blobCount = blobRefs.size;
  /* `totalEntries` 的语义是「**将实际产出**多少条目」，不是「登记了多少」。
     2026-12-06 审计实证的缺陷：旧实现按 `recordEntries.length + blobCount +
     messageRefs.size` 报数，而 `messageRefs` 里只要有孤儿 messages（找不到对应
     session）就会在第二趟被跳过；`blobRefs` 里定位不到 hub 路径的 blob 同样被跳。
     于是进度条能走到 100%，产物条目却更少 —— 用户看到「成功但少了东西」。
     现在改为「保守下界 + 运行时真值」双轨：
     - 返回对象上的 `totalEntries`：可达的最大条数（不含已知会跳过的孤儿，
       但无法在第 1 趟完全确定 message↔session 配对，故按已配对计）；
     - `entries()` 生成器在每 yield 一条时累计 `produced`，`close()` 后可由
       `producedCount()` 读到**真实产出数**，供报告与 UI 使用（同源、可复核）。 */
  const messageSessions = [...messageRefs.keys()].filter((name) => {
    const info = classifyPtEntry(name);
    return Boolean(info) && isPlainObject(getRecord('chats', 'sessions', info.id));
  }).length;
  const passthroughCount = passthroughRefs.size;
  const totalEntries = recordEntries.length + blobCount + messageSessions + passthroughCount;
  let produced = 0;

  // 重建出的 hub 条目 → 转换管线可消费的「源条目」形态（与 zip reader 的 entry 同契约）。
  const toEntry = (name, data, size) => ({
    fileName: name,
    isDirectory: false,
    crc32: null,
    uncompressedSize: size ?? data.byteLength,
    skip() {},
    async read() {
      return data;
    },
    async openStream() {
      return new Blob([data]).stream();
    },
  });

  // ---- 第 2 趟：读大块（blob + messages + 旁路）并重建 ----
  async function* entries() {
    // 统一出口：每产出一条即计数（`producedCount()` 与 `totalEntries` 同源可核）。
    const emit = (name, data, size) => {
      produced += 1;
      return toEntry(name, data, size);
    };

    for (const entry of recordEntries) yield emit(entry.name, entry.data);

    const reader = await io.openReader(sourcePath);
    try {
      for await (const entry of reader.entries()) {
        if (entry.isDirectory) {
          entry.skip();
          continue;
        }
        const name = entry.fileName;
        const info = classifyPtEntry(name);
        if (!info) {
          entry.skip();
          continue;
        }

        if (info.kind === 'blobs') {
          const hubName = blobHubPath(info, getRecord);
          if (!hubName) {
            /* 无法定位 hub 路径的 blob（未知 module / 缺 assets 索引记录）：
               旧实现直接 skip ⇒ 静默丢。现改为旁路保留原始字节。 */
            const bytes = await entry.read();
            if (verifyIntegrity) await assertEntryHash(name, bytes, manifest, hashByPath);
            warn(`blob ${name} 无法定位用户目录路径，已原样保留到 ${PT_PRIVATE_PREFIX}`);
            yield emit(`${PT_PRIVATE_PREFIX}${name}`, bytes);
            continue;
          }
          if (!readBlobs) {
            entry.skip();
            yield emit(hubName, new Uint8Array(0), entry.uncompressedSize ?? 0);
            continue;
          }
          const bytes = await entry.read();
          if (verifyIntegrity) await assertEntryHash(name, bytes, manifest, hashByPath);
          yield emit(hubName, bytes);
          continue;
        }

        // messages 记录：与对应 sessions 记录合成一个 jsonl
        if (info.moduleId === 'chats' && info.collection === 'messages') {
          const session = getRecord('chats', 'sessions', info.id);
          if (!isPlainObject(session)) {
            // 孤儿 messages：不得丢失原始字节，旁路保留。
            const bytes = await entry.read();
            if (verifyIntegrity) await assertEntryHash(name, bytes, manifest, hashByPath);
            warn(`聊天消息 ${name} 找不到对应会话记录，已原样保留到 ${PT_PRIVATE_PREFIX}`);
            yield emit(`${PT_PRIVATE_PREFIX}${name}`, bytes);
            continue;
          }
          const bytes = await entry.read();
          if (verifyIntegrity) await assertEntryHash(name, bytes, manifest, hashByPath);
          const messages = parseJsonBytes(bytes);
          if (!Array.isArray(messages)) {
            warn(`聊天消息 ${name} 不是数组，已原样保留到 ${PT_PRIVATE_PREFIX}`);
            yield emit(`${PT_PRIVATE_PREFIX}${name}`, bytes);
            continue;
          }
          const hubName = chatHubPath(session);
          if (!hubName) {
            warn(`会话 ${info.id} 缺少 ownerAlias/legacyFileName，已原样保留到 ${PT_PRIVATE_PREFIX}`);
            yield emit(`${PT_PRIVATE_PREFIX}${name}`, bytes);
            continue;
          }
          const lines = [session.header, ...messages].map((value) => JSON.stringify(value));
          yield emit(hubName, TEXT_ENCODER.encode(lines.join('\n')));
          continue;
        }

        /* 未知 module 的 records：第 1 趟已登记旁路，这里原样带走。 */
        const passthrough = passthroughRefs.get(name);
        if (passthrough) {
          const bytes = await entry.read();
          if (verifyIntegrity) await assertEntryHash(name, bytes, manifest, hashByPath);
          warn(`PT 私有模块条目 ${name} 无法语义重建，已原样保留到 ${PT_PRIVATE_PREFIX}`);
          yield emit(passthrough.hubName, bytes);
          continue;
        }

        entry.skip();
      }
    } finally {
      await reader.close();
    }
  }

  return {
    entries,
    close: async () => {},
    /** 可达条目上限（规划用；真实产出以 `producedCount()` 为准）。 */
    totalEntries,
    /** 已实际产出的条目数（遍历结束后即为真值，与 totalEntries 同源可核）。 */
    producedCount: () => produced,
    /** 未能语义重建、改走 `_pt_private/` 旁路的条目名（审计与报告用）。 */
    passthroughEntries: () => [...passthroughRefs.keys()],
    thirdPartyFolders,
    manifest,
  };
}

/** 由 blob 坐标 + 记录索引定位 hub 路径。 */
function blobHubPath(info, getRecord) {
  if (info.moduleId === 'characters' && info.collection === 'avatars') {
    // blob id 即头像文件名（`<name>.png`），本身带卡，直接作为 ST 角色卡落位。
    return `characters/${info.id}`;
  }
  if (info.moduleId === 'assets') {
    const record = getRecord('assets', 'index', info.id);
    return assetHubPath(record);
  }
  return null;
}

/** 会话记录 → `chats/<角色目录>/<文件名>.jsonl`。 */
function chatHubPath(session) {
  const ownerAlias = typeof session.ownerAlias === 'string' ? session.ownerAlias : '';
  const legacyFileName = typeof session.legacyFileName === 'string' ? session.legacyFileName : '';
  if (!ownerAlias || !legacyFileName) return null;
  const directory = ownerAlias.replace(/\.png$/i, '');
  return `chats/${directory}/${legacyFileName}`;
}

/** 重建 `image-metadata.json`（背景虚拟分组 + 每图元数据）；无内容时返回 null。 */
function buildImageMetadata(records) {
  const images = {};
  let imageCount = 0;
  for (const [, rec] of records) {
    if (rec.moduleId !== 'assets' || rec.collection !== 'index') continue;
    const record = rec.value;
    if (!isPlainObject(record?.imageMetadata) || typeof record.legacyPath !== 'string') continue;
    const { path: _p, addedTimestamp: _t, ...meta } = record.imageMetadata;
    images[record.legacyPath.replace(/^\/+/, '')] = meta;
    imageCount += 1;
  }
  const folders = [];
  for (const [, rec] of records) {
    if (rec.moduleId !== 'assets' || rec.collection !== 'background-folders') continue;
    const folder = rec.value;
    if (!isPlainObject(folder) || typeof folder.id !== 'string') continue;
    folders.push({
      id: folder.id,
      name: typeof folder.name === 'string' ? folder.name : folder.id,
      thumbnailFile: typeof folder.thumbnailFile === 'string' ? folder.thumbnailFile : '',
    });
  }
  if (imageCount === 0 && folders.length === 0) return null;
  return { images, folders };
}

/** 逐条目 sha256 校验：manifest 有该条目的期望哈希且不匹配即抛错（不产出残缺包）。 */
async function assertEntryHash(name, bytes, manifest, hashByPath) {  let expected = hashByPath.get(name);
  if (!expected && manifest) {
    const file = manifest.files.find((f) => f.path === name);
    expected = file?.sha256;
    if (expected) hashByPath.set(name, expected);
  }
  if (!expected) return;
  const actual = await sha256Hex(bytes);
  if (actual !== expected.toLowerCase()) {
    throw new PtArchiveError('hash-mismatch', `PT 归档条目校验失败（内容与 manifest 不符）: ${name}`);
  }
}

/* ============================================================================
 * PT 原生归档**写端**：hub → PT 模块模型
 * ----------------------------------------------------------------------------
 * 2026-12-06 审计 B-3（高危结构性缺口）：本模块此前只有 reader，没有 writer，
 * 因此「任何宿主 → PT 原生归档」无法生成，TT/PT 互转存在结构性损失。
 *
 * 本段实现 reader 的**逆映射**：
 *   hub（ST 摊平用户目录视角）
 *     → modules/<moduleId>/{records,blobs}/<collection>/<id>.{json,bin}
 *     + manifest.json（逐条目真实 sha256 / size / module 统计）
 *
 * 三条硬约束：
 * 1. **可逆优先**：reader 认识的每一类都映射回等价模块；
 * 2. **不可逆的绝不静默丢**：`_compat/**`（跨宿主私有沙箱）、`_pt_private/**`
 *    （上一轮 reader 旁路保留的原始条目）、`_tauritavern/**` 一律原样带回，
 *    以 `modules/passthrough/blobs/hub-<n>/<原名>.bin` 形式保留并在报告中点名。
 *    选择 blobs 而非 records：它们不属于 PT 的 JSON 记录模型，混入会污染
 *    records 语义；blobs 是「任意字节」桶，语义正确。
 * 3. **纯逻辑**：只吃条目清单、吐条目清单；落盘由调用方用 writer 完成。
 * ==========================================================================*/

/** 写端省略的类目（派生缓存 / 历史快照：PT 导入后自行重建，带了反而误导）。 */
export const PT_WRITER_SKIPPED_PREFIXES = Object.freeze([
  'thumbnails/',
  'vectors/',
  'backups/',
]);

/** ST 预设目录 → PT 预设类型（`PT_PRESET_DIRECTORIES` 的逆映射）。 */
const PRESET_DIR_TO_PT_TYPE = Object.freeze(
  Object.fromEntries(Object.entries(PT_PRESET_DIRECTORIES).map(([type, dir]) => [dir, type])),
);

/** ST 资源目录前缀 → PT 资源集合（`PT_ASSET_DIRECTORIES` 的逆映射，长前缀优先）。 */
const ASSET_PREFIX_TO_PT_COLLECTION = Object.freeze(
  Object.entries(PT_ASSET_DIRECTORIES)
    .map(([collection, prefix]) => [`${prefix}/`, collection])
    .sort((a, b) => b[0].length - a[0].length),
);

/** 归档路径里的单段安全编码（PT 用 `encodeURIComponent`，见 fixtures/gen.js）。 */
function encodeSegment(value) {
  return encodeURIComponent(String(value));
}

/** 由记录体字节解析 JSON 对象；解析不了返回 null（调用方决定降级策略）。 */
function parseJsonObjectOrNull(bytes) {
  const value = parseJsonBytes(bytes);
  return isPlainObject(value) ? value : null;
}

/** 极简 MIME 猜测（只用于 PT assets 索引的可读字段，不影响字节）。 */
function guessMimeType(fileName) {
  const ext = String(fileName).toLowerCase().match(/\.[^.]+$/)?.[0] || '';
  const table = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
    '.avif': 'image/avif', '.bmp': 'image/bmp',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
    '.mp4': 'video/mp4', '.webm': 'video/webm',
    '.json': 'application/json', '.txt': 'text/plain', '.pdf': 'application/pdf',
  };
  return table[ext] || 'application/octet-stream';
}

/** 规划一条 record 条目。 */
function makeRecord(moduleId, collection, id, bytes) {
  return {
    path: `modules/${encodeSegment(moduleId)}/records/${encodeSegment(collection)}/${encodeSegment(id)}.json`,
    moduleId,
    kind: 'record',
    collection,
    id,
    bytes,
  };
}

/** 规划一条 blob 条目。 */
function makeBlob(moduleId, collection, id, bytes) {
  return {
    path: `modules/${encodeSegment(moduleId)}/blobs/${encodeSegment(collection)}/${encodeSegment(id)}.bin`,
    moduleId,
    kind: 'blob',
    collection,
    id,
    bytes,
  };
}

/**
 * 把 hub 条目清单规划成 PT 归档条目（**纯函数**：不读不写、无 IO、无 await）。
 *
 * @param {Array<{path?:string, fileName?:string, name?:string, bytes?:Uint8Array, data?:Uint8Array}>} entries
 * @param {object} [options]
 * @param {boolean} [options.includeSecrets=true] 是否写 `secrets` 模块
 * @param {boolean} [options.keepPassthrough=true] 是否原样保留不可逆条目
 * @returns {{files: Array<object>, skipped: Array<{path:string, reason:string}>,
 *   counts: {total:number, planned:number, skipped:number, byModule:object}}}
 */
export function planPtNativeArchive(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const opts = options && typeof options === 'object' ? options : {};
  const includeSecrets = opts.includeSecrets !== false;
  const keepPassthrough = opts.keepPassthrough !== false;

  const files = [];
  const skipped = [];
  const byModule = {};
  let passthroughSeq = 0;

  const push = (file) => {
    files.push(file);
    byModule[file.moduleId] = (byModule[file.moduleId] || 0) + 1;
  };
  const pushPassthrough = (hubPath, bytes, reason) => {
    if (!keepPassthrough) {
      skipped.push({ path: hubPath, reason });
      return;
    }
    passthroughSeq += 1;
    push(makeBlob('passthrough', 'hub', `hub-${passthroughSeq}`, bytes));
    skipped.push({ path: hubPath, reason: `${reason}（已原样保留到 passthrough 模块）` });
  };

  for (const entry of list) {
    const hubPath = normalizeHubPath(entry?.path ?? entry?.fileName ?? entry?.name ?? '');
    if (!hubPath) continue;
    const bytes = entry?.bytes ?? entry?.data;
    if (!bytes || typeof bytes.byteLength !== 'number') {
      skipped.push({ path: hubPath, reason: '条目缺少字节' });
      continue;
    }

    // ---- 派生缓存 / 历史快照：PT 导入后自动重建 ----
    if (PT_WRITER_SKIPPED_PREFIXES.some((prefix) => hubPath.startsWith(prefix))) {
      skipped.push({ path: hubPath, reason: 'PT 派生缓存/历史快照，导入后自动重建' });
      continue;
    }

    // ---- 不可逆的跨宿主私有件：原样保留，不丢 ----
    if (
      hubPath.startsWith('_compat/')
      || hubPath.startsWith(PT_PRIVATE_PREFIX)
      || hubPath.startsWith('_tauritavern/')
    ) {
      pushPassthrough(hubPath, bytes, '跨宿主私有件，PT 无对应模块');
      continue;
    }

    // ---- 设置 / 密钥 / 统计 单例 ----
    if (hubPath === 'settings.json') {
      const value = parseJsonObjectOrNull(bytes);
      if (!value) { skipped.push({ path: hubPath, reason: 'settings.json 不是 JSON 对象' }); continue; }
      push(makeRecord('settings', 'documents', 'current', encodeJson(value)));
      continue;
    }
    if (hubPath === 'secrets.json') {
      if (!includeSecrets) { skipped.push({ path: hubPath, reason: '按选项排除密钥回灌' }); continue; }
      const value = parseJsonObjectOrNull(bytes);
      if (!value) { skipped.push({ path: hubPath, reason: 'secrets.json 不是 JSON 对象' }); continue; }
      push(makeRecord('secrets', 'store', 'current', encodeJson({ secrets: value })));
      continue;
    }
    if (hubPath === 'stats.json') {
      const value = parseJsonObjectOrNull(bytes);
      if (!value) { skipped.push({ path: hubPath, reason: 'stats.json 不是 JSON 对象' }); continue; }
      push(makeRecord('stats', 'documents', 'current', encodeJson(value)));
      continue;
    }

    // ---- 角色卡：PNG/JSON 卡 → characters/cards 记录 + avatars blob ----
    if (hubPath.startsWith('characters/')) {
      const fileName = hubPath.slice('characters/'.length);
      if (!fileName || fileName.includes('/')) {
        skipped.push({ path: hubPath, reason: '角色卡位于子目录，PT 只认单层卡文件' });
        continue;
      }
      const cardValue = parseJsonObjectOrNull(bytes);
      push(makeRecord('characters', 'cards', fileName, encodeJson({
        id: fileName,
        avatarFile: fileName,
        card: cardValue,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })));
      // 头像 blob 即带卡 PNG 本体：reader 侧据此直接还原 `characters/<avatarFile>`。
      push(makeBlob('characters', 'avatars', fileName, bytes));
      continue;
    }

    // ---- 世界书 ----
    if (hubPath.startsWith('worlds/')) {
      const fileName = hubPath.slice('worlds/'.length);
      if (!fileName.endsWith('.json')) { skipped.push({ path: hubPath, reason: '世界书不是 .json' }); continue; }
      const document = parseJsonObjectOrNull(bytes);
      if (!document) { skipped.push({ path: hubPath, reason: '世界书不是 JSON 对象' }); continue; }
      const legacyFileId = fileName.slice(0, -'.json'.length);
      push(makeRecord('world-books', 'books', legacyFileId, encodeJson({
        id: legacyFileId, legacyFileId, name: legacyFileId, document,
      })));
      continue;
    }

    // ---- 聊天：`chats/<dir>/<file>.jsonl`（首行 header + 后续消息）→ sessions + messages ----
    if (hubPath.startsWith('chats/')) {
      const rest = hubPath.slice('chats/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) { skipped.push({ path: hubPath, reason: '聊天路径缺少角色目录' }); continue; }
      const ownerDir = rest.slice(0, slash);
      const legacyFileName = rest.slice(slash + 1);
      const lines = TEXT_DECODER.decode(bytes).split('\n').filter((line) => line.trim());
      let header = {};
      let messageLines = lines;
      if (lines.length) {
        try {
          header = JSON.parse(lines[0]);
          messageLines = lines.slice(1);
        } catch { /* 首行不是 JSON ⇒ 全当消息，header 用空对象兜底 */ }
      }
      const messageValues = messageLines
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter((value) => value !== null);
      const id = legacyFileName.replace(/\.jsonl$/i, '');
      push(makeRecord('chats', 'sessions', id, encodeJson({
        id,
        ownerAlias: `${ownerDir}.png`,
        characterName: header?.character_name ?? ownerDir,
        legacyFileName,
        header,
        chatMetadata: {},
        messageCount: messageValues.length,
      })));
      push(makeRecord('chats', 'messages', id, encodeJson(messageValues)));
      continue;
    }

    // ---- 群聊 / 群组元数据：PT 无对应模块，原样保留 ----
    if (hubPath.startsWith('group chats/') || hubPath.startsWith('groups/')) {
      pushPassthrough(hubPath, bytes, 'PT 无群聊/群组模块');
      continue;
    }

    // ---- 预设 ----
    const slash = hubPath.indexOf('/');
    if (slash > 0) {
      const dir = hubPath.slice(0, slash);
      const ptType = PRESET_DIR_TO_PT_TYPE[dir];
      if (ptType) {
        const fileName = hubPath.slice(slash + 1);
        if (!fileName.endsWith('.json')) { skipped.push({ path: hubPath, reason: '预设不是 .json' }); continue; }
        const value = parseJsonObjectOrNull(bytes);
        if (!value) { skipped.push({ path: hubPath, reason: '预设不是 JSON 对象' }); continue; }
        const name = fileName.slice(0, -'.json'.length);
        push(makeRecord('presets', 'documents', `${ptType}:${name}`, encodeJson({
          id: `${ptType}:${name}`, type: ptType, name, value,
        })));
        continue;
      }
    }

    // ---- 资源（背景 / 头像 / 人物设定图 / 附件） ----
    const assetMatch = ASSET_PREFIX_TO_PT_COLLECTION.find(([prefix]) => hubPath.startsWith(prefix));
    if (assetMatch) {
      const [prefix, collection] = assetMatch;
      const fileName = hubPath.slice(prefix.length);
      push(makeRecord('assets', 'index', fileName, encodeJson({
        id: fileName,
        collection,
        legacyPath: `/${hubPath}`,
        filename: fileName,
        mimeType: guessMimeType(fileName),
      })));
      push(makeBlob('assets', collection, fileName, bytes));
      continue;
    }

    // ---- 其余：原样保留（不静默丢） ----
    pushPassthrough(hubPath, bytes, 'PT 无对应模块');
  }

  return {
    files,
    skipped,
    counts: {
      total: list.length,
      planned: files.length,
      skipped: skipped.length,
      byModule,
    },
  };
}

/** hub 路径归一（与 `routeSource` 的 hub 视角一致）。 */
function normalizeHubPath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * 生成 PT 原生归档（端到端，含 manifest 与字节落盘）。
 *
 * @param {object} params
 * @param {{createWriter: function}} params.io IO 适配器（只用 `createWriter`）
 * @param {Array<object>} params.entries hub 条目清单（`{path, bytes}`）
 * @param {object} [params.destination] writer 落点（默认由 io.createWriter 决定）
 * @param {object} [params.manifestMeta] 追加/覆盖 manifest 顶层字段
 * @param {(message:string)=>void} [params.onWarning] 逐条跳过原因
 * @param {boolean} [params.includeSecrets=true]
 * @param {boolean} [params.keepPassthrough=true]
 * @returns {Promise<{manifest:object, skipped:Array<object>, counts:object,
 *   written:number, plan:object}>}
 */
export async function writePtNativeArchive({
  io,
  entries,
  destination,
  manifestMeta,
  onWarning,
  includeSecrets = true,
  keepPassthrough = true,
}) {
  if (!io || typeof io.createWriter !== 'function') {
    throw new PtArchiveError('no-io', 'writePtNativeArchive: 需要有效的 io 适配器');
  }
  const warn = typeof onWarning === 'function' ? onWarning : () => {};
  const plan = planPtNativeArchive(entries, { includeSecrets, keepPassthrough });

  // 逐条目实算 sha256（manifest 不得虚报：大小与哈希都必须来自真实字节）。
  const descriptors = [];
  const moduleStats = new Map();
  for (const file of plan.files) {
    const sha256 = await sha256Hex(file.bytes);
    descriptors.push({
      path: file.path,
      moduleId: file.moduleId,
      kind: file.kind,
      collection: file.collection,
      id: file.id,
      size: file.bytes.byteLength,
      sha256,
      updatedAt: new Date().toISOString(),
    });
    const stat = moduleStats.get(file.moduleId) || { records: 0, blobs: 0, totalBytes: 0 };
    if (file.kind === 'blob') stat.blobs += 1; else stat.records += 1;
    stat.totalBytes += file.bytes.byteLength;
    moduleStats.set(file.moduleId, stat);
  }

  const manifest = {
    format: PT_ARCHIVE_FORMAT,
    schemaVersion: PT_ARCHIVE_SCHEMA_VERSION,
    archiveId: `spt-${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    appVersion: '1.0.0',
    includeSecrets: includeSecrets === true,
    modules: [...moduleStats.entries()].map(([moduleId, stat]) => ({
      moduleId,
      displayName: moduleId,
      dataVersion: 1,
      sensitive: moduleId === 'secrets',
      recordCount: stat.records,
      blobCount: stat.blobs,
      totalBytes: stat.totalBytes,
    })),
    files: descriptors,
    ...(manifestMeta && typeof manifestMeta === 'object' ? manifestMeta : {}),
  };

  const writer = await io.createWriter(destination);
  let written = 0;
  try {
    await writer.add(PT_MANIFEST_PATH, encodeJson(manifest));
    written += 1;
    for (const file of plan.files) {
      await writer.add(file.path, file.bytes);
      written += 1;
    }
    await writer.close();
  } catch (err) {
    // 失败必须 abort()（与 delta.js 同纪律）：不得把半成品收成「看着完整」的归档。
    try { await writer.abort(); } catch { /* 忽略中止异常 */ }
    throw err;
  }

  for (const item of plan.skipped) warn(`PT 写端跳过 ${item.path}：${item.reason}`);

  return {
    manifest,
    skipped: plan.skipped,
    counts: { ...plan.counts, written },
    written,
    /** 规划结果（含逐条字节，供 round-trip 测试直接核验）。 */
    plan,
  };
}
