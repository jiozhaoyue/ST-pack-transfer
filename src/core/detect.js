import { zipIo } from './zip-io.js';
/* JSON 容错解析唯一真源（自带 UTF-8 解码与 BOM 剥离）。 */
import { parseJsonSafe } from './codec-utils.js';

export const LAYOUTS = Object.freeze({
  ST: 'st',            // zip 根摊平 ST 用户目录,无 manifest
  L: 'l',              // 同 ST 摊平 + manifest.json{schemaVersion,handle,selection}
  TT: 'tt',            // data/ 根(TT 导出,PT 的 TT 迁移包同形)
  PT_NATIVE: 'pt-native', // PT 原生归档(manifest 带 per-file moduleId/sha256),v1 不支持
  UNKNOWN: 'unknown',
});

/**
 * 归一化归档内路径：统一 `/` 分隔符并剥离前导 `./` 或 `/`。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeEntryPath(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '');
}

/**
 * 剥离单层外壳目录前缀（如 Windows 右键压缩多套的一层文件夹）并规范化路径。
 * @param {string} entryName
 * @param {string} [rootPrefix='']
 * @returns {string}
 */
export function stripPathPrefix(entryName, rootPrefix = '') {
  const norm = normalizeEntryPath(entryName);
  if (rootPrefix && norm.startsWith(rootPrefix)) {
    return norm.slice(rootPrefix.length);
  }
  return norm;
}

/** TT `data/` 根下属于宿主系统/共享扩展而非用户 handle 的目录名 */
export const TT_SYSTEM_DATA_DIRS = Object.freeze([
  '_tauritavern',
  'extensions',
  '_cache',
  '_css',
  '_errors',
  'logs',
  'cache',
]);

const TT_SYSTEM_DATA_DIR_SET = new Set(TT_SYSTEM_DATA_DIRS);

/**
 * 若归一化路径位于 TT 用户数据根（`data/default-user/...` 或非系统 `data/<handle>/...`）下，
 * 返回相对该用户根的 hub 路径；否则返回 `null`。
 * @param {string} normPath
 * @returns {string|null}
 */
export function ttUserRelativePath(normPath) {
  if (!normPath || !normPath.startsWith('data/')) return null;
  if (normPath.startsWith('data/default-user/')) {
    return normPath.slice('data/default-user/'.length);
  }
  const slash = normPath.indexOf('/', 'data/'.length);
  if (slash <= 'data/'.length) return null;
  const segment = normPath.slice('data/'.length, slash);
  if (TT_SYSTEM_DATA_DIR_SET.has(segment) || segment.startsWith('.')) return null;
  return normPath.slice(slash + 1);
}

/** 已知酒馆包根级保留名称：存在这些顶层目录/文件时，不视作“单层外包装目录” */
const RESERVED_PACKAGE_ROOTS = new Set([
  'data',
  'characters',
  'chats',
  'worlds',
  'groups',
  'user',
  'backgrounds',
  'extensions',
  'thumbnails',
  'backups',
  'themes',
  'playlists',
  'public',
  '_tauritavern',
  '_convert',
  '_cache',
  '_css',
  '_errors',
  '_compat',
  'manifest.json',
  'settings.json',
  'secrets.json',
  'image-metadata.json',
  '_engine_dump.bin',
  '_engine_meta.json',
  'extensions-index.json',
]);

const TT_PLATFORM_TAGS = new Set([
  'tt',
  'tauritavern',
  'tauri-tavern',
  'pt',
  'puretavern',
  'pure-tavern',
]);

function hasExplicitTtManifestTag(manifest) {
  if (!manifest || typeof manifest !== 'object') return false;
  for (const field of ['platform', 'generator', 'target', 'source', 'format']) {
    const val = manifest[field];
    if (typeof val === 'string' && TT_PLATFORM_TAGS.has(val.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function analyzeNormalizedEntries(names, manifestBuffer, splitManifestBuffer) {
  let hasTtStrongRoot = false;
  let hasDataHandleRoot = false;
  let hasDataAuxiliary = false;
  let hasCharactersRoot = false;
  let hasSettingsRoot = false;
  let hasFlatTavernRoot = false;
  let detectedHandle = null;

  for (const name of names) {
    if (!name) continue;
    if (name.startsWith('data/default-user/')) {
      hasTtStrongRoot = true;
      detectedHandle = 'default-user';
    } else if (
      name.startsWith('data/_tauritavern/')
      || name.startsWith('_tauritavern/')
      || name.startsWith('data/extensions/')
      || name.startsWith('data/_cache/')
      || name.startsWith('data/_css/')
      || name.startsWith('data/_errors/')
      || name === 'data/content.log'
      || name.startsWith('data/content.log.')
    ) {
      hasTtStrongRoot = true;
    } else if (name.startsWith('data/')) {
      const match = name.match(/^data\/([^/]+)\//);
      if (match && match[1]) {
        const segment = match[1];
        if (segment === 'logs' || segment === 'cache') {
          hasDataAuxiliary = true;
        } else if (!TT_SYSTEM_DATA_DIR_SET.has(segment) && !segment.startsWith('.')) {
          hasDataHandleRoot = true;
          if (!detectedHandle) detectedHandle = segment;
        }
      }
    } else if (name.startsWith('characters/') || name === 'characters') {
      hasCharactersRoot = true;
      hasFlatTavernRoot = true;
    } else if (name === 'settings.json') {
      hasSettingsRoot = true;
      hasFlatTavernRoot = true;
    } else if (
      name.startsWith('chats/')
      || name.startsWith('worlds/')
      || name.startsWith('groups/')
      || name.startsWith('user/')
      || name.startsWith('backgrounds/')
      || name.startsWith('extensions/')
      || name.startsWith('public/scripts/extensions/')
      || name === 'secrets.json'
    ) {
      hasFlatTavernRoot = true;
    }
  }

  // 1. 根 manifest.json：仅认 PT 原生精确格式（pure-tavern-archive 或 files[].moduleId），
  //    严禁将任意含 `format` 字段的清单误判为 PT_NATIVE。
  const manifest = manifestBuffer ? parseJson(manifestBuffer) : null;
  if (manifest && typeof manifest === 'object') {
    if (manifest.handle) {
      detectedHandle = manifest.handle;
    }
    const perFileManifest = Array.isArray(manifest.files)
      && manifest.files.some((file) => file && typeof file === 'object' && 'moduleId' in file);
    if (manifest.format === 'pure-tavern-archive' || perFileManifest) {
      return { layout: LAYOUTS.PT_NATIVE, evidence: 'manifest carries pure-tavern-archive / moduleId list', handle: detectedHandle };
    }
  }

  // 2. 分卷包专属 _convert/split-manifest.json 判定
  const splitManifest = splitManifestBuffer ? parseJson(splitManifestBuffer) : null;
  if (splitManifest && typeof splitManifest === 'object') {
    if (splitManifest.handle) detectedHandle = splitManifest.handle;
    const rawTarget = (typeof splitManifest.target === 'string' && splitManifest.target.trim())
      ? splitManifest.target
      : splitManifest.source;
    const tgt = (typeof rawTarget === 'string' ? rawTarget : '').trim().toLowerCase();
    if (tgt === 'l' || tgt === 'luker') {
      return { layout: LAYOUTS.L, evidence: 'split-manifest indicates Luker part', handle: detectedHandle };
    }
    if (tgt === 'tt' || tgt === 'tauritavern') {
      return { layout: LAYOUTS.TT, evidence: 'split-manifest indicates TauriTavern part', handle: detectedHandle };
    }
    if (tgt === 'st' || tgt === 'sillytavern') {
      return { layout: LAYOUTS.ST, evidence: 'split-manifest indicates SillyTavern part', handle: detectedHandle };
    }
    // target=pt 或无法识别：不在此假装成功，落到下面的内容路径。
  }

  // 3. TauriTavern 内容特征与显式清单标识（优先于通用 Luker schemaVersion 检查）
  if (
    hasExplicitTtManifestTag(manifest)
    || hasTtStrongRoot
    || hasDataHandleRoot
    || (hasDataAuxiliary && !hasFlatTavernRoot)
  ) {
    return { layout: LAYOUTS.TT, evidence: 'entries under TT data layout or manifest marker', handle: detectedHandle || 'default-user' };
  }

  // 4. Luker 根 manifest.json 判定
  if (
    manifest
    && typeof manifest === 'object'
    && (
      'schemaVersion' in manifest
      || 'selection' in manifest
      || manifest.generator === 'Luker'
      || manifest.platform === 'luker'
      || manifest.target === 'l'
      || manifest.source === 'luker'
    )
  ) {
    return { layout: LAYOUTS.L, evidence: 'manifest.json indicates Luker layout', handle: detectedHandle };
  }

  // 5. 扁平酒馆用户目录特征（ST）
  if (hasCharactersRoot || hasSettingsRoot || hasFlatTavernRoot) {
    return { layout: LAYOUTS.ST, evidence: 'flat user directory entries', handle: detectedHandle };
  }

  return { layout: LAYOUTS.UNKNOWN, evidence: 'no recognizable layout marker', handle: detectedHandle };
}

/**
 * 识别源布局（仅基于归档条目结构与清单内容，禁止任何文件名启发）。
 * 判定顺序：
 * 1) 根 manifest.json 精确匹配 pure-tavern-archive / files[].moduleId → pt-native
 * 2) _convert/split-manifest.json 显式标注的目标/源布局
 * 3) data/ 下 TT 结构特征（default-user / _tauritavern / extensions / _cache / 自定义 handle）或 TT 清单标识 → tt
 * 4) 根 manifest.json 携带 Luker 特征（schemaVersion / selection / generator 等） → l
 * 5) 根 characters/、settings.json 或其它扁平酒馆用户目录 → st
 * 6) 若以上均为 unknown 且全包共有一层外包装目录，剥离该目录后重试（返回 rootPrefix）
 * 7) 其余 unknown
 */
export async function detectFromReader(reader, _opts = {}) {
  const names = [];
  let manifestBuffer = null;
  let splitManifestBuffer = null;
  let sharedTopDir = undefined; // string | null (null 表示存在多个顶级段或根文件)
  let wrapperManifestBuffer = null;
  let wrapperSplitBuffer = null;

  for await (const entry of reader.entries()) {
    const name = normalizeEntryPath(entry.fileName);
    if (!name) {
      entry.skip();
      continue;
    }
    names.push(name);

    const slash = name.indexOf('/');
    const topSegment = slash >= 0 ? name.slice(0, slash) : name;
    if (sharedTopDir === undefined) {
      sharedTopDir = (slash > 0 && !RESERVED_PACKAGE_ROOTS.has(topSegment)) ? topSegment : null;
    } else if (sharedTopDir !== null && (slash <= 0 || topSegment !== sharedTopDir)) {
      sharedTopDir = null;
      wrapperManifestBuffer = null;
      wrapperSplitBuffer = null;
    }

    if (name === 'manifest.json') {
      manifestBuffer = await entry.read();
      continue;
    }
    if (name === '_convert/split-manifest.json') {
      splitManifestBuffer = await entry.read();
      continue;
    }
    if (sharedTopDir) {
      if (name === `${sharedTopDir}/manifest.json`) {
        wrapperManifestBuffer = await entry.read();
        continue;
      }
      if (name === `${sharedTopDir}/_convert/split-manifest.json`) {
        wrapperSplitBuffer = await entry.read();
        continue;
      }
    }
    entry.skip();
  }

  const direct = analyzeNormalizedEntries(names, manifestBuffer, splitManifestBuffer);
  if (direct.layout !== LAYOUTS.UNKNOWN) {
    return { ...direct, rootPrefix: '' };
  }

  if (sharedTopDir) {
    const prefix = `${sharedTopDir}/`;
    const unwrappedNames = names
      .filter((n) => n.startsWith(prefix))
      .map((n) => n.slice(prefix.length));
    const wrapped = analyzeNormalizedEntries(unwrappedNames, wrapperManifestBuffer, wrapperSplitBuffer);
    if (wrapped.layout !== LAYOUTS.UNKNOWN) {
      return { ...wrapped, evidence: `${wrapped.evidence} (unwrapped ${prefix})`, rootPrefix: prefix };
    }
  }

  return { ...direct, rootPrefix: '' };
}

/**
 * JSON 容错解析：**实现唯一真源在 `codec-utils.parseJsonSafe`**。
 * 该实现已内含 UTF-8 解码与 BOM 剥离，故此处不再维护本地 TextDecoder 与 try/catch。
 */
const parseJson = (data) => parseJsonSafe(data);

/**
 * 识别指定 zip 源（Blob/File 或路径）的布局（仅基于归档内容）
 * @param {Blob|File|string} source
 * @param {object} [_opts]
 */
export async function detectLayout(source, _opts = {}) {
  const reader = await zipIo.openReader(source);
  try {
    return await detectFromReader(reader);
  } finally {
    await reader.close();
  }
}

