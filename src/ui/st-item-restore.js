/**
 * ST 分项回灌执行层（PLAN §1.2 冻结契约）。
 *
 * 存在原因（2026-12-06 审计实证）：SillyTavern **没有任何整包恢复端点**
 * （`/api/users/restore` 与 `/api/users/restore-backup` 在 ST 1.19.1 全仓不存在），
 * 但它提供了覆盖 10 类数据的**当前用户命名空间内**分项写入端点，普通用户即可调用。
 * 计划层（`src/core/st-restore-plan.js`）只输出「有序端点调用清单」，本模块负责
 * **真正按序发请求**，并把每条结果如实汇总（成功 / 跳过 / 失败），绝不静默吞错。
 *
 * 与计划层的分工是硬的：
 * - 计划层：零 DOM、零网络，只决定「这条条目该打哪个端点、什么请求体形态」；
 * - 执行层（本模块）：按 `kind` 分派适配器，串行执行，逐条记结果；
 * - 接入层：`host-bridge.js` 提供 CSRF / 句柄 / 取消，`index.js` 负责 UI 与报告。
 *
 * 三条不可妥协的语义（对应审计 §B3、§C4）：
 * 1. **settings 必须先 GET 再深合并再 POST**：ST 的 `/api/settings/save` 是
 *    `JSON.stringify(request.body)` **整文件覆盖**（`src/endpoints/settings.js:206-217`），
 *    直接 PUT 会清空当前用户其它设置。合并只覆盖包内出现的顶层键。
 * 2. **一次一调用、串行**：ST 端并发写同名文件行为未定义，且 `chats/save` 会自动建目录，
 *    乱序会制造归属歧义。
 * 3. **失败不中断整批**（G-20）：单条失败只记该条，批次继续，最后如实汇报
 *    「哪些成功、哪些跳过、哪些失败及原因」——不把部分成功报成全部成功。
 *
 * 权限事实（决定「普通用户能不能用」）：上述端点全部挂在 `requireLoginMiddleware`
 * 之后，只要求登录、**不要求 admin**；唯一需要 admin 的是全局扩展安装
 * （`extensions/install` 的 `global:true`），本执行层不会主动使用它。
 * 因此普通用户与管理员在「分项回灌」上能力几乎相同，差别只在全局扩展与跨用户账号管理。
 *
 * 明确不做（由计划层判为 skipped，本模块不尝试）：
 * `assets/`、`user/files/`（无字节上传端点）、`extensions/`（实体不能直传，只能按 Git URL 重装）、
 * `thumbnails/`、`vectors/`（派生缓存）、`backups/`（历史快照）。
 */

import { decodeUtf8, encodeUtf8, toBase64 } from '../core/codec-utils.js';
import {
  ST_DATA_KINDS,
  ST_ENDPOINTS,
  ST_OP_KINDS,
  ST_RESTORE_CATEGORIES,
  ST_SKIP_REASON_TEXT,
  ST_SKIP_REASONS,
} from '../core/st-restore-plan.js';

/** CSRF 头名（与 ST `/csrf-token` 契约一致；宿主其它端点同一套）。 */
export const ST_CSRF_HEADER = 'X-CSRF-Token';

/** 逐条执行状态（报告与 UI 共用同一套词，避免各写一份字符串）。 */
export const ITEM_STATUS = Object.freeze({
  RESTORED: 'restored',
  SKIPPED: 'skipped',
  FAILED: 'failed',
});

/** 失败原因码（稳定码，UI 可映射；`error` 里同时保留原始文案）。 */
export const ITEM_FAIL_REASONS = Object.freeze({
  MISSING_BYTES: 'missing-bytes',
  BAD_PAYLOAD: 'bad-payload',
  HTTP_ERROR: 'http-error',
  NETWORK_ERROR: 'network-error',
  ABORTED: 'aborted',
  UNKNOWN_KIND: 'unknown-kind',
  UNSAFE_TARGET: 'unsafe-target',
});

/** 合并 settings 时禁止穿透的键（原型污染防线，与深合并实现配套）。 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** ST `/api/images/upload` 只接受这些格式（`src/constants.js:528` MEDIA_EXTENSIONS 子集）。 */
const IMAGE_FORMATS = new Set(['bmp', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']);

/* ────────────────────────── 小工具（纯函数，便于单测） ────────────────────────── */

/**
 * 深度合并「包内值」到「现值」，只覆盖包内出现的键。
 *
 * 语义选择（有意为之，不是偷懒）：
 * - 普通对象递归合并，保留本机存在但包里没有的子键；
 * - **数组整体替换**——ST 的 settings 里数组多为列表语义（如 `world_info`、
 *   `quickReplySlots`），按下标合并会产生既非包内也非本机的第三种状态；
 * - `null` 视为「显式清空」，照常覆盖（包内确实写了 null）；
 * - `undefined` 不覆盖（JSON 里不存在 undefined，只有内存对象可能）。
 *
 * @param {object} current 本机现值（`GET /api/settings/get` 的 `settings` 字段）
 * @param {object} incoming 包内值（`settings.json` 解析结果）
 * @returns {object} 合并后的新对象（不改动入参）
 */
export function deepMergeSettings(current, incoming) {
  const base = isPlainObject(current) ? current : {};
  const patch = isPlainObject(incoming) ? incoming : {};
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (value === undefined) continue;
    const prev = out[key];
    if (isPlainObject(value) && isPlainObject(prev)) {
      out[key] = deepMergeSettings(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 普通对象判定（排除数组 / null / Blob / Date 等）。 */
function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 取文件扩展名（小写，不含点）；无扩展名返回空串。 */
function extOf(fileName) {
  const dot = String(fileName || '').lastIndexOf('.');
  return dot > 0 ? String(fileName).slice(dot + 1).toLowerCase() : '';
}

/**
 * 取文件名主干（先取最后一段再剥扩展名）。
 *
 * 必须先去目录：ST 的 `presets/save`、`themes/save`、`chats/save` 都用主干当名字，
 * 传入 `themes/Warm.json` 却得到 `themes/Warm` 会在目标侧建出名为 `themes` 的伪条目。
 */
function stemOf(fileName) {
  const name = baseOf(fileName);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** 取路径最后一段。 */
function baseOf(path) {
  const value = String(path || '');
  const slash = value.lastIndexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

/**
 * 取父目录路径（`chats/Alice/a.jsonl` → `chats/Alice`）。
 * 用于聊天「按卡目录」与 `user/images/<角色>/` 的归属判定。
 */
function parentOf(path) {
  const value = String(path || '');
  const slash = value.lastIndexOf('/');
  return slash > 0 ? value.slice(0, slash) : '';
}

/**
 * 把字节内容解成字符串。
 * @param {Uint8Array|ArrayBuffer|Blob|string} data
 * @returns {Promise<string>}
 */
async function toText(data) {
  if (typeof data === 'string') return data;
  if (!data) return '';
  if (typeof Blob !== 'undefined' && data instanceof Blob) return await data.text();
  let bytes = data;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  if (bytes && ArrayBuffer.isView(bytes)) {
    return decodeUtf8(bytes);
  }
  return String(data);
}

/**
 * 把任意字节形态收敛成 `Uint8Array`（multipart / base64 都需要）。
 * @param {Uint8Array|ArrayBuffer|Blob|string} data
 * @returns {Promise<Uint8Array>}
 */
async function toBytes(data) {
  if (!data) return new Uint8Array(0);
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === 'string') return encodeUtf8(data);
  return new Uint8Array(0);
}

/** Uint8Array → base64（复用 codec-utils 单源实现，零 Buffer/btoa 依赖）。 */
function bytesToBase64(bytes) {
  return toBase64(bytes);
}

/** 读响应体为 JSON；非 JSON / 空体返回 null（不抛，交由调用方判成败）。 */
async function readJsonSafe(response) {
  if (!response) return null;
  try {
    if (typeof response.json === 'function') return await response.json();
  } catch { /* 非 JSON 体（如 worldinfo 的纯文本 400） */ }
  try {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (!text) return null;
      try { return JSON.parse(text); } catch { return null; }
    }
  } catch { /* 体读取失败按无体处理 */ }
  return null;
}

/** 读响应体为文本（错误详情用；失败返回空串）。 */
async function readTextSafe(response) {
  if (!response || typeof response.text !== 'function') return '';
  try {
    return (await response.text()) || '';
  } catch {
    return '';
  }
}

/** 构造可携带状态码的错误（报告里要能显示真实 HTTP 状态）。 */
function httpError(status, detail) {
  const err = new Error(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
  err.code = ITEM_FAIL_REASONS.HTTP_ERROR;
  err.status = status;
  return err;
}

/** 取消判定（外部 signal 或内部安全阀）。 */
function ensureNotAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('已取消');
    err.name = 'AbortError';
    err.code = ITEM_FAIL_REASONS.ABORTED;
    throw err;
  }
}

/* ────────────────────────── 计划归一 ────────────────────────── */

/**
 * 把入参归一成 `{ ops, skipped }`。
 *
 * 允许直接传计划对象（`buildStRestorePlan` 的返回值），也允许只传 `ops` 数组
 * （部分调用方只关心执行）；两种都收敛到同一形状，避免出现第二套分支。
 *
 * @param {object|Array} plan
 * @returns {{ops: Array<object>, skipped: Array<object>}}
 */
export function normalizeRestorePlan(plan) {
  if (Array.isArray(plan)) return { ops: plan.filter(Boolean), skipped: [] };
  const ops = Array.isArray(plan?.ops) ? plan.ops.filter(Boolean) : [];
  const skipped = Array.isArray(plan?.skipped) ? plan.skipped.filter(Boolean) : [];
  return { ops, skipped };
}

/* ────────────────────────── 载荷适配器 ────────────────────────── */

/**
 * 把「一条计划条目 + 字节」翻译成端点要的请求。
 *
 * 每个适配器只回答两件事：打哪个 URL、带什么体。所有字段名都在这里集中，
 * 并且逐条对应 ST 服务端源码（见各分支注释的锚点），**不靠猜**。
 *
 * @param {object} op 计划条目（`{kind, endpoint, path, dataKind, meta}`）
 * @param {Uint8Array|Blob|string} data 条目字节
 * @param {{makeForm:(entries:object[])=>object}} ctx
 * @returns {Promise<{url:string, method:string, body:any, headers:object, note?:string}>}
 */
async function buildRequest(op, data, ctx) {
  const path = String(op.path || '');
  const base = baseOf(path);
  const kind = op.kind;

  switch (kind) {
    /* 角色卡：multipart 字段名固定 `avatar`（ST `server-main.js:269` 的 `.single('avatar')`），
       `file_type` 决定服务端解析器，`preserved_name` 让文件名不被改写。 */
    case ST_OP_KINDS.CHARACTER_IMPORT: {
      const format = extOf(base);
      if (!format) throw httpError(0, '角色卡缺少扩展名，无法判定格式');
      const form = ctx.makeForm([
        { name: 'avatar', bytes: await toBytes(data), filename: base },
        { name: 'file_type', value: format },
        { name: 'preserved_name', value: base },
      ]);
      return { url: op.endpoint, method: 'POST', body: form, headers: {} };
    }

    /* 聊天：`{avatar_url, file_name, chat:[…]}`；`avatar_url` 必填且走
       `validateAvatarUrlMiddleware`（`chats.js:545`），`file_name` 由服务端补 `.jsonl`。 */
    case ST_OP_KINDS.CHAT_SAVE: {
      const cardDir = baseOf(parentOf(path));
      const cardName = String(op.meta?.cardName || cardDir || '').replace(/\.png$/i, '');
      if (!cardName) throw httpError(0, '聊天条目缺少角色卡目录，无法定位 avatar_url');
      const chat = await parseChatLines(data, path);
      return {
        url: op.endpoint,
        method: 'POST',
        body: { avatar_url: `${cardName}.png`, file_name: stemOf(base), chat, force: false },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 群聊：`{id, chat:[…]}` → `group chats/<id>.jsonl`（`chats.js:922`）。 */
    case ST_OP_KINDS.GROUP_CHAT_SAVE: {
      const chat = await parseChatLines(data, path);
      return {
        url: op.endpoint,
        method: 'POST',
        body: { id: stemOf(base), chat, force: false },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 群组元数据：`groups/edit` 直接把 body 落成 `groups/<id>.json`（`groups.js:178`），
       故 body 必须是完整群组对象，`id` 不可缺。 */
    case ST_OP_KINDS.GROUP_EDIT: {
      const parsed = await parseJson(data, path);
      const id = String(parsed?.id || stemOf(base));
      return {
        url: op.endpoint,
        method: 'POST',
        body: { ...parsed, id },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 世界书：`worldinfo/edit` 校验 `data.entries` 后原子覆盖（`worldinfo.js:134`），保原名。 */
    case ST_OP_KINDS.WORLDINFO_EDIT: {
      const parsed = await parseJson(data, path);
      if (!parsed || typeof parsed !== 'object' || !('entries' in parsed)) {
        throw httpError(0, '世界书缺少 entries 列表，ST 会以 400 拒绝');
      }
      return {
        url: op.endpoint,
        method: 'POST',
        body: { name: stemOf(base), data: parsed },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 预设：`{apiId, name, preset}`；apiId 由计划层从目录反查（`presets.js:9`）。 */
    case ST_OP_KINDS.PRESET_SAVE: {
      const apiId = String(op.meta?.apiId || '');
      if (!apiId) throw httpError(0, '预设条目缺少 apiId，无法定位目录');
      const preset = await parseJson(data, path);
      return {
        url: op.endpoint,
        method: 'POST',
        body: { apiId, name: stemOf(base), preset },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 主题 / MovingUI / 快捷回复：服务端把 `request.body` 整份落盘并以 `body.name` 命名，
       所以 body 必须包含 name 与全部内容（`themes.js:10`、`moving-ui.js:8`、`quick-replies.js:10`）。 */
    case ST_OP_KINDS.THEME_SAVE:
    case ST_OP_KINDS.MOVING_UI_SAVE:
    case ST_OP_KINDS.QUICK_REPLIES_SAVE: {
      const parsed = await parseJson(data, path);
      const body = isPlainObject(parsed) ? { ...parsed } : {};
      body.name = String(body.name || stemOf(base));
      return { url: op.endpoint, method: 'POST', body, headers: { 'Content-Type': 'application/json' } };
    }

    /* 背景：multipart `avatar`，服务端用 `originalname` 经 sanitize 后落到 `backgrounds/`
       （`backgrounds.js:135`），因此 multipart 的 filename 必须带真实扩展名。 */
    case ST_OP_KINDS.BACKGROUND_UPLOAD: {
      const form = ctx.makeForm([
        { name: 'avatar', bytes: await toBytes(data), filename: base },
      ]);
      return { url: op.endpoint, method: 'POST', body: form, headers: {} };
    }

    /* 用户头像：multipart `avatar` + `overwrite_name`（`avatars.js:41`，走 Jimp 裁剪重编码）。 */
    case ST_OP_KINDS.AVATAR_UPLOAD: {
      const form = ctx.makeForm([
        { name: 'avatar', bytes: await toBytes(data), filename: base },
        { name: 'overwrite_name', value: base },
      ]);
      return { url: op.endpoint, method: 'POST', body: form, headers: {} };
    }

    /* 人物设定图：base64 JSON（`images.js:39`），`format` 必须在白名单内，
       `filename` 与 `ch_name` 决定落点（`user/images/<ch>/<name>.<fmt>`）。 */
    case ST_OP_KINDS.USER_IMAGE_UPLOAD: {
      const format = extOf(base);
      if (!IMAGE_FORMATS.has(format)) {
        throw httpError(0, `ST 不接受 .${format || '?'} 作为设定图格式`);
      }
      const parent = parentOf(path);
      const segments = String(parent).split('/').filter(Boolean);
      const chName = segments.length >= 3 ? segments[segments.length - 1] : '';
      const bytes = await toBytes(data);
      return {
        url: op.endpoint,
        method: 'POST',
        body: {
          image: bytesToBase64(bytes),
          format,
          filename: stemOf(base),
          ...(chName ? { ch_name: chName } : {}),
        },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    /* 扩展：只能按 Git URL 重装（`extensions.js:92`）；`global:true` 需 admin，默认不传。 */
    case ST_OP_KINDS.EXTENSION_INSTALL: {
      const parsed = await parseJson(data, path);
      const url = String(parsed?.url || '');
      if (!url) throw httpError(0, '扩展清单条目缺少 Git URL');
      return {
        url: op.endpoint,
        method: 'POST',
        body: { url, branch: String(parsed?.branch || ''), global: false },
        headers: { 'Content-Type': 'application/json' },
      };
    }

    default:
      throw Object.assign(new Error(`未知操作类型：${String(kind)}`), {
        code: ITEM_FAIL_REASONS.UNKNOWN_KIND,
      });
  }
}

/** 解析 JSON 条目（失败抛 `bad-payload`，报告里能看出是哪条坏）。 */
async function parseJson(data, path) {
  const text = await toText(data);
  if (!text.trim()) throw Object.assign(new Error('条目内容为空'), { code: ITEM_FAIL_REASONS.BAD_PAYLOAD });
  try {
    return JSON.parse(text);
  } catch (err) {
    throw Object.assign(
      new Error(`JSON 解析失败：${err?.message || err}（${path}）`),
      { code: ITEM_FAIL_REASONS.BAD_PAYLOAD },
    );
  }
}

/**
 * 解析聊天条目为消息数组。
 *
 * ST `chats/save` 只接受 `Array.isArray(body.chat)`（`chats.js:550`）。包内 `.jsonl`
 * 是「一行一条消息」，但也有旧包写成整份 JSON 数组，两种都要能读——
 * 读到坏行直接报错，**不静默丢消息**（丢一条就是丢一段对话）。
 */
async function parseChatLines(data, path) {
  const text = await toText(data);
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* 落到按行解析 */ }
  }
  const out = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      throw Object.assign(
        new Error(`第 ${i + 1} 行不是合法 JSON（${path}）：${err?.message || err}`),
        { code: ITEM_FAIL_REASONS.BAD_PAYLOAD },
      );
    }
  }
  return out;
}

/* ────────────────────────── 密钥回灌 ────────────────────────── */

/**
 * `secrets.json` → 逐条 `POST /api/secrets/write`。
 *
 * 事实约束（审计 §B3.6）：密钥**只能写不能读回原值**（`allowKeysExposure` 默认 false），
 * 所以这里只做「按包内明文写入并标为 active」，无法在之后校验值是否一致——
 * 报告里必须如实写明「已写入，不可回读校验」，不得声称「已验证」。
 *
 * ST 文件形状：`{ [key]: [{ id, value, label, active }] }`（`secrets.js:204` 的 `writeSecret`）。
 *
 * @returns {Promise<{written:number, failed:number, details:object[]}>}
 */
async function restoreSecrets(data, { fetchFn, headers, signal, path }) {
  const parsed = await parseJson(data, path);
  const details = [];
  let written = 0;
  if (!isPlainObject(parsed)) return { written, failed: 0, details };
  for (const [key, list] of Object.entries(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const entries = Array.isArray(list) ? list : [];
    // 只写 active 那一条（ST 语义是「同一 key 只有一条生效」）；都没有则取最后一条。
    const active = entries.filter((it) => it && typeof it.value === 'string' && it.value);
    const pick = active.find((it) => it.active === true) || active[active.length - 1];
    if (!pick) {
      details.push({ key, status: ITEM_STATUS.SKIPPED, reason: '包内无所属明文值' });
      continue;
    }
    try {
      ensureNotAborted(signal);
      const response = await fetchFn(ST_ENDPOINTS.secretsWrite, {
        method: 'POST',
        credentials: 'include',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: pick.value, label: String(pick.label || key) }),
        signal,
      });
      if (!response?.ok) throw httpError(response?.status ?? 0, await readTextSafe(response));
      written += 1;
      details.push({ key, status: ITEM_STATUS.RESTORED, readable: false });
    } catch (err) {
      details.push({ key, status: ITEM_STATUS.FAILED, error: String(err?.message || err) });
    }
  }
  const failed = details.filter((d) => d.status === ITEM_STATUS.FAILED).length;
  return { written, failed, details };
}

/* ────────────────────────── settings 深合并 ────────────────────────── */

/**
 * GET 现状 → 深合并 → POST 整文件。
 *
 * ST 的 `/get` 在 1.19.1 是 **POST**（`settings.js:219` `router.post('/get')`），
 * 不是 GET；审计原文写的「GET」是语义描述，实现必须按真实方法名发请求，
 * 否则会得到一个 404 并把它误报成「宿主没有该端点」。
 *
 * 响应形状：`{ settings, koboldai_settings, … }`，其中 `settings` 是**字符串**
 * （服务端 `fs.readFileSync` 未解析，`settings.js:222`）。这里两种都兼容。
 *
 * @returns {Promise<{body:object, mergedKeys:string[], currentKeys:number}>}
 */
async function loadAndMergeSettings(data, { fetchFn, headers, signal, path }) {
  ensureNotAborted(signal);
  const incoming = await parseJson(data, path);
  if (!isPlainObject(incoming)) {
    throw Object.assign(new Error('settings 包内值不是对象，拒绝整文件覆盖'), {
      code: ITEM_FAIL_REASONS.BAD_PAYLOAD,
    });
  }

  const response = await fetchFn(ST_ENDPOINTS.settingsGet, {
    method: 'POST',
    credentials: 'include',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal,
  });
  if (!response?.ok) throw httpError(response?.status ?? 0, await readTextSafe(response));
  const payload = await readJsonSafe(response);
  let current = payload?.settings;
  if (typeof current === 'string') {
    try { current = JSON.parse(current); } catch { current = null; }
  }
  if (!isPlainObject(current)) {
    // 读不到现状就**不能**写：整文件覆盖会把用户设置清空（比「恢复失败」严重得多）。
    throw Object.assign(
      new Error('读取当前设置失败（响应不含可解析的 settings），已拒绝整文件覆盖以免清空本机设置'),
      { code: ITEM_FAIL_REASONS.BAD_PAYLOAD },
    );
  }

  const merged = deepMergeSettings(current, incoming);
  const mergedKeys = Object.keys(incoming).filter((k) => !FORBIDDEN_KEYS.has(k));
  return { body: merged, mergedKeys, currentKeys: Object.keys(current).length };
}

/* ────────────────────────── 主入口 ────────────────────────── */

/**
 * 执行 ST 分项回灌计划（PLAN §1.2 冻结契约）。
 *
 * @param {object|Array} plan `buildStRestorePlan()` 的返回值，或直接 `ops` 数组
 * @param {object} [options]
 * @param {Function} [options.fetchFn] fetch 实现（默认 `globalThis.fetch`；测试注入）
 * @param {string} [options.csrfToken] CSRF token（ST 私有端点强制 `X-CSRF-Token`）
 * @param {Function} [options.readEntry] **必需**：`(path) => Uint8Array|Blob|string`，
 *   按条目路径取字节。计划层只带元数据（避免整包驻留内存），字节由调用方按需供给。
 * @param {Function} [options.onProgress] 逐条进度回调 `({done,total,path,category,status})`
 * @param {AbortSignal} [options.signal] 取消信号（中止后剩余条目记 skipped）
 * @param {Function} [options.makeForm] multipart 构造器（默认用 FormData；测试可注入）
 * @param {boolean} [options.stopOnAbort=true] 取消后是否停止（默认停止）
 * @returns {Promise<{restored:Array<object>, skipped:Array<object>, failed:Array<object>,
 *   byCategory:object, counts:{total:number, restored:number, skipped:number, failed:number},
 *   settings:{merged:boolean, keys:string[]}, secrets:object|null, aborted:boolean}>}
 */
export async function executeStItemRestore(plan, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch?.bind(globalThis);
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有 fetch，无法执行分项回灌');
  const readEntry = typeof opts.readEntry === 'function' ? opts.readEntry : null;
  const signal = opts.signal || null;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const makeForm = typeof opts.makeForm === 'function' ? opts.makeForm : defaultFormFactory;
  const stopOnAbort = opts.stopOnAbort !== false;
  const completedPaths = opts.completedPaths instanceof Set
    ? opts.completedPaths
    : new Set(Array.isArray(opts.completedPaths) ? opts.completedPaths : []);
  const onItemDone = typeof opts.onItemDone === 'function' ? opts.onItemDone : null;

  const { ops, skipped: planSkipped } = normalizeRestorePlan(plan);

  const headers = {};
  if (opts.csrfToken) headers[ST_CSRF_HEADER] = String(opts.csrfToken);

  const restored = [];
  const skipped = [];
  const failed = [];
  const byCategory = {};
  const ctx = { makeForm };
  let settingsReport = { merged: false, keys: [] };
  let secretsReport = null;
  let aborted = false;

  /** 记一类结果（同时维护逐类目计数，报告与 UI 同源）。 */
  const tally = (category, status) => {
    const cat = String(category || 'other');
    if (!byCategory[cat]) byCategory[cat] = { restored: 0, skipped: 0, failed: 0 };
    byCategory[cat][status] += 1;
  };

  /** 计划层已判定的跳过项先进报告：用户必须看到「哪些明确不恢复、为什么」。 */
  for (const item of planSkipped) {
    const record = {
      path: String(item?.path || ''),
      category: String(item?.category || ''),
      status: ITEM_STATUS.SKIPPED,
      reason: String(item?.reason || ST_SKIP_REASONS.NO_ENDPOINT),
      reasonText: String(
        item?.reasonText
        || ST_SKIP_REASON_TEXT[item?.reason]
        || ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.NO_ENDPOINT],
      ),
      source: 'plan',
    };
    skipped.push(record);
    tally(record.category, ITEM_STATUS.SKIPPED);
  }

  /** 依赖端点失败台账：只用于在报告里加提示，**不**据此跳过条目（见文件头注释）。 */
  const failedEndpoints = new Set();

  const total = ops.length;
  for (let index = 0; index < total; index += 1) {
    const op = ops[index];
    const path = String(op?.path || '');
    const category = String(op?.category || '');

    if (completedPaths.has(path)) {
      const record = { path, category, status: ITEM_STATUS.RESTORED, endpoint: String(op?.endpoint || ''), resumed: true };
      restored.push(record);
      tally(category, ITEM_STATUS.RESTORED);
      await onItemDone?.(path, record);
      onProgress?.({ done: index + 1, total, path, category, status: ITEM_STATUS.RESTORED });
      continue;
    }

    if (aborted && stopOnAbort) {
      const record = { path, category, status: ITEM_STATUS.SKIPPED, reason: ITEM_FAIL_REASONS.ABORTED, reasonText: '已取消，未执行' };
      skipped.push(record);
      tally(category, ITEM_STATUS.SKIPPED);
      continue;
    }

    try {
      ensureNotAborted(signal);

      if (!readEntry) {
        throw Object.assign(
          new Error('未提供 readEntry，无法取得条目字节（计划层只带元数据）'),
          { code: ITEM_FAIL_REASONS.MISSING_BYTES },
        );
      }
      const data = await readEntry(path);
      if (data == null) {
        throw Object.assign(
          new Error('读不到条目字节（包内该条目已丢失或未解压）'),
          { code: ITEM_FAIL_REASONS.MISSING_BYTES },
        );
      }

      // settings 与 secrets 是「一类一条」的特例，其余按类目逐条打端点。
      if (op.kind === ST_OP_KINDS.SETTINGS_MERGE) {
        const merged = await loadAndMergeSettings(data, { fetchFn, headers, signal, path });
        ensureNotAborted(signal);
        const response = await fetchFn(ST_ENDPOINTS.settingsSave, {
          method: 'POST',
          credentials: 'include',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(merged.body),
          signal,
        });
        if (!response?.ok) throw httpError(response?.status ?? 0, await readTextSafe(response));
        settingsReport = { merged: true, keys: merged.mergedKeys };
        const record = {
          path,
          category,
          status: ITEM_STATUS.RESTORED,
          endpoint: ST_ENDPOINTS.settingsSave,
          note: `已与本机现值深合并（覆盖 ${merged.mergedKeys.length} 个顶层键，保留其余 ${Math.max(0, merged.currentKeys - merged.mergedKeys.length)} 个）`,
        };
        restored.push(record);
        tally(category, ITEM_STATUS.RESTORED);
        await onItemDone?.(path, record);
        onProgress?.({ done: index + 1, total, path, category, status: ITEM_STATUS.RESTORED });
        continue;
      }

      if (op.kind === ST_OP_KINDS.SECRETS_WRITE) {
        const result = await restoreSecrets(data, { fetchFn, headers, signal, path });
        secretsReport = { written: result.written, failed: result.failed, details: result.details, readable: false };
        if (result.written > 0) {
          restored.push({
            path,
            category,
            status: ITEM_STATUS.RESTORED,
            endpoint: ST_ENDPOINTS.secretsWrite,
            note: `已逐条写入 ${result.written} 个密钥；ST 默认不可回读原值，故未做值校验`,
          });
          tally(category, ITEM_STATUS.RESTORED);
        }
        if (result.failed > 0) {
          failed.push({
            path,
            category,
            status: ITEM_STATUS.FAILED,
            endpoint: ST_ENDPOINTS.secretsWrite,
            error: `${result.failed} 个密钥写入失败`,
            details: result.details.filter((d) => d.status === ITEM_STATUS.FAILED),
          });
          tally(category, ITEM_STATUS.FAILED);
          failedEndpoints.add(ST_ENDPOINTS.secretsWrite);
        }
        if (result.written === 0 && result.failed === 0) {
          skipped.push({
            path,
            category,
            status: ITEM_STATUS.SKIPPED,
            reason: ST_SKIP_REASONS.NO_ENDPOINT,
            reasonText: '包内 secrets.json 没有可写的明文值',
          });
          tally(category, ITEM_STATUS.SKIPPED);
        }
        onProgress?.({ done: index + 1, total, path, category, status: ITEM_STATUS.RESTORED });
        continue;
      }

      const request = await buildRequest(op, data, ctx);
      const response = await fetchFn(request.url, {
        method: request.method,
        credentials: 'include',
        headers: { ...headers, ...request.headers },
        body: request.body,
        signal,
      });
      if (!response?.ok) {
        const detail = await readTextSafe(response);
        throw httpError(response?.status ?? 0, detail.slice(0, 200));
      }

      const record = {
        path,
        category,
        status: ITEM_STATUS.RESTORED,
        endpoint: request.url,
        ...(request.note ? { note: request.note } : {}),
      };
      restored.push(record);
      tally(category, ITEM_STATUS.RESTORED);
      await onItemDone?.(path, record);
      onProgress?.({ done: index + 1, total, path, category, status: ITEM_STATUS.RESTORED });
    } catch (err) {
      const isAbort = err?.name === 'AbortError' || err?.code === ITEM_FAIL_REASONS.ABORTED;
      if (isAbort) aborted = true;
      const record = {
        path,
        category,
        status: isAbort ? ITEM_STATUS.SKIPPED : ITEM_STATUS.FAILED,
        endpoint: String(op?.endpoint || ''),
        reason: String(err?.code || (isAbort ? ITEM_FAIL_REASONS.ABORTED : ITEM_FAIL_REASONS.NETWORK_ERROR)),
        error: String(err?.message || err),
        ...(err?.status ? { statusCode: err.status } : {}),
      };
      if (isAbort) {
        skipped.push({ ...record, reasonText: '已取消，未执行' });
        tally(category, ITEM_STATUS.SKIPPED);
      } else {
        failed.push(record);
        tally(category, ITEM_STATUS.FAILED);
        if (op?.endpoint) failedEndpoints.add(String(op.endpoint));
      }
      onProgress?.({
        done: index + 1, total, path, category,
        status: isAbort ? ITEM_STATUS.SKIPPED : ITEM_STATUS.FAILED,
      });
      // 失败不中断整批（G-20）：单条写坏不该让其余类目全部放弃。
    }
  }

  const counts = {
    total: total + planSkipped.length,
    restored: restored.length,
    skipped: skipped.length,
    failed: failed.length,
  };

  /* 依赖端点失败的「软提示」：计划层的 dependsOn 表达的是**顺序**（如 chats 依赖 characters
     先建目录），不是硬阻塞——因为 ST 的 chats/save 会自动建目录，硬跳过反而会丢数据。
     这里只把事实说出来，交给 UI 决定怎么呈现。 */
  const dependencyWarnings = [];
  for (const op of ops) {
    const deps = Array.isArray(op?.dependsOn) ? op.dependsOn : [];
    for (const dep of deps) {
      if (failedEndpoints.has(dep)) {
        dependencyWarnings.push({
          path: String(op.path || ''),
          missing: String(dep),
          note: '其依赖端点本轮有失败项，该条目仍已尝试（ST 端点多数会自动建目录）',
        });
        break;
      }
    }
  }

  return {
    restored,
    skipped,
    failed,
    byCategory,
    counts,
    settings: settingsReport,
    secrets: secretsReport,
    dependencyWarnings,
    aborted,
  };
}

/** 默认 multipart 构造器（浏览器 / Node 18+ 都有 FormData）。 */
function defaultFormFactory(entries) {
  if (typeof FormData === 'undefined') {
    throw Object.assign(new Error('当前环境没有 FormData，无法上传二进制类目'), {
      code: ITEM_FAIL_REASONS.BAD_PAYLOAD,
    });
  }
  const form = new FormData();
  for (const entry of entries) {
    if (Object.prototype.hasOwnProperty.call(entry, 'value')) {
      form.append(entry.name, String(entry.value));
    } else {
      const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || 0);
      const blob = new Blob([bytes], { type: entry.type || 'application/octet-stream' });
      form.append(entry.name, blob, entry.filename || 'file.bin');
    }
  }
  return form;
}

/**
 * 分项回灌的能力自述（UI / Docs 取同一份真源，禁止各写一套）。
 *
 * 这里是**执行层事实**：哪些类目真能写、哪些只能写不可校验。
 * 与 `host-capabilities.js` 的 `HOST_MATRIX.st` 保持一致（后者是声明，这里是落地清单）。
 */
export const ST_ITEM_RESTORE_SUPPORT = Object.freeze({
  bulkRestore: false,
  itemRestore: true,
  /** 可完整回灌（逐条、保原名或按端点语义落盘）。 */
  fullCategories: Object.freeze([
    ST_RESTORE_CATEGORIES.CHARACTERS,
    ST_RESTORE_CATEGORIES.CHATS,
    ST_RESTORE_CATEGORIES.GROUP_CHATS,
    ST_RESTORE_CATEGORIES.GROUPS,
    ST_RESTORE_CATEGORIES.LOREBOOKS,
    ST_RESTORE_CATEGORIES.PRESETS,
    ST_RESTORE_CATEGORIES.THEMES,
    ST_RESTORE_CATEGORIES.MOVING_UI,
    ST_RESTORE_CATEGORIES.QUICK_REPLIES,
    ST_RESTORE_CATEGORIES.BACKGROUNDS,
    ST_RESTORE_CATEGORIES.USER_AVATARS,
    ST_RESTORE_CATEGORIES.USER_IMAGES,
  ]),
  /** 有条件：需先 GET 再深合并（settings）/ 只能写不能读回校验（secrets）。 */
  conditionalCategories: Object.freeze([
    ST_RESTORE_CATEGORIES.SETTINGS,
    ST_RESTORE_CATEGORIES.SECRETS,
  ]),
  /** 明确不支持（计划层已判 skipped，这里供 UI 直出原因）。 */
  unsupportedCategories: Object.freeze({
    assets: ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.ASSET_NO_UPLOAD],
    extensions: ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.EXTENSION_NEEDS_GIT],
    globalExtensions: ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.GLOBAL_EXTENSION_ADMIN],
    derivedCache: ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.DERIVED_CACHE],
    backups: ST_SKIP_REASON_TEXT[ST_SKIP_REASONS.BACKUP_SNAPSHOT],
  }),
  /** 权限事实：全部端点只要求登录，不要求 admin。 */
  requiresAdmin: false,
});

export const __internals = Object.freeze({
  buildRequest,
  parseChatLines,
  parseJson,
  toBytes,
  toText,
  bytesToBase64,
  extOf,
  stemOf,
  baseOf,
  parentOf,
  isPlainObject,
  defaultFormFactory,
  ST_DATA_KINDS,
});
