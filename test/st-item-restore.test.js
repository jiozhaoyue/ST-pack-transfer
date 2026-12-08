/**
 * ST 分项回灌执行层单测（PLAN §1.2 冻结契约 + 2026-12-06 审计实证）。
 *
 * 断言的是**故障形态与契约事实**，不是实现细节：
 * - settings 必须先 GET（真实方法是 POST `/api/settings/get`，不是 GET）再深合并再 POST，
 *   否则整文件覆盖会清空本机其它设置；
 * - 一次一调用、串行；单条失败**不**中断整批，且必须如实进 `failed`；
 * - 计划层判定的跳过项必须原样进报告（不静默丢弃）；
 * - 每条载荷字段名对齐 ST 1.19.1 真实端点（multipart 字段是 `avatar`、
 *   `chats/save` 要 `avatar_url`+`file_name`+`chat`、`worldinfo/edit` 要 `{name,data.entries}`）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  executeStItemRestore,
  deepMergeSettings,
  normalizeRestorePlan,
  ST_ITEM_RESTORE_SUPPORT,
  ITEM_STATUS,
  ITEM_FAIL_REASONS,
  ST_CSRF_HEADER,
  __internals,
} from '../src/ui/st-item-restore.js';
import {
  restoreStItemsToHost,
  hostRestoreMatrix,
  stItemRestoreCapability,
} from '../src/ui/host-bridge.js';
import { zipIo } from '../src/core/zip-io.js';
import {
  buildStRestorePlan,
  ST_ENDPOINTS,
  ST_OP_KINDS,
  ST_RESTORE_CATEGORIES,
  ST_SKIP_REASONS,
} from '../src/core/st-restore-plan.js';

const enc = (value) => new TextEncoder().encode(value);
const json = (value) => enc(JSON.stringify(value));

/** 从任意请求体里尽量还原出「可断言的东西」，不关心 FormData 内部实现。 */
function bodyOf(init) {
  const body = init?.body;
  if (body == null) return null;
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return body; }
  }
  if (typeof body.get === 'function') {
    const out = {};
    for (const [key, value] of body.entries()) out[key] = value;
    return out;
  }
  return body;
}

/** 可编程 fetch 替身：按 URL 返回预设响应，并记录每次调用。 */
function fakeFetch(routes = {}) {
  const calls = [];
  const fn = vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: bodyOf(init), headers: init.headers || {} });
    const handler = routes[String(url)];
    if (typeof handler === 'function') return handler(init, calls.length);
    if (handler) return handler;
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
  });
  fn.calls = calls;
  return fn;
}

const ok = (payload = { ok: true }) => ({
  ok: true,
  status: 200,
  json: async () => payload,
  text: async () => JSON.stringify(payload),
});
const httpFail = (status, detail = '') => ({
  ok: false,
  status,
  json: async () => null,
  text: async () => detail,
});

/** 六类数据的真实「包内条目 → 字节」样本（路径与 ST 备份包同形）。 */
function sampleEntries() {
  return {
    'settings.json': json({ theme: 'dark', user_name: 'Tester', nested: { a: 1 } }),
    'characters/Alice.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    'chats/Alice/2026-01-01.jsonl': enc('{"name":"Alice","mes":"hi"}\n{"name":"User","mes":"yo"}'),
    'worlds/Lore.json': json({ entries: { '0': { uid: 0, key: ['dragon'] } } }),
    'groups/1700000000000.json': json({ id: '1700000000000', name: 'Party', members: ['Alice.png'] }),
    'themes/Warm.json': json({ name: 'Warm', main_text: '#fff' }),
  };
}

describe('deepMergeSettings · 深合并语义（禁止整文件覆盖）', () => {
  it('只覆盖包内出现的顶层键，本机独有键保留', () => {
    const current = { a: 1, b: 2, keep: 'mine' };
    const merged = deepMergeSettings(current, { b: 99 });
    expect(merged).toEqual({ a: 1, b: 99, keep: 'mine' });
    expect(current).toEqual({ a: 1, b: 2, keep: 'mine' }); // 不改入参
  });

  it('嵌套对象递归合并，数组整体替换（不按下标合并）', () => {
    const current = { obj: { x: 1, y: 2 }, list: [1, 2, 3] };
    const merged = deepMergeSettings(current, { obj: { y: 20 }, list: [9] });
    expect(merged.obj).toEqual({ x: 1, y: 20 });
    expect(merged.list).toEqual([9]);
  });

  it('null 视为显式清空；undefined 不覆盖', () => {
    const merged = deepMergeSettings({ a: 1, b: 2 }, { a: null, b: undefined });
    expect(merged.a).toBeNull();
    expect(merged.b).toBe(2);
  });

  it('原型污染键被拒绝（__proto__ / constructor / prototype）', () => {
    const patch = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"ok":1}');
    const merged = deepMergeSettings({}, patch);
    expect(merged.ok).toBe(1);
    expect({}.polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(merged, 'constructor')).toBe(false);
  });

  it('非对象入参收敛为空对象（不抛）', () => {
    expect(deepMergeSettings(null, null)).toEqual({});
    expect(deepMergeSettings(undefined, { a: 1 })).toEqual({ a: 1 });
  });
});

describe('normalizeRestorePlan · 入参归一', () => {
  it('接受计划对象、裸 ops 数组与非数组', () => {
    expect(normalizeRestorePlan({ ops: [{ path: 'a' }], skipped: [{ path: 'b' }] }))
      .toEqual({ ops: [{ path: 'a' }], skipped: [{ path: 'b' }] });
    expect(normalizeRestorePlan([{ path: 'a' }])).toEqual({ ops: [{ path: 'a' }], skipped: [] });
    expect(normalizeRestorePlan(null)).toEqual({ ops: [], skipped: [] });
    expect(normalizeRestorePlan({ ops: [null, { path: 'a' }] })).toEqual({ ops: [{ path: 'a' }], skipped: [] });
  });
});

describe('executeStItemRestore · settings 先 GET 再深合并再 POST', () => {
  it('GET 用真实方法 POST /api/settings/get，合并后整文件 POST，且顺序严格', async () => {
    const entries = sampleEntries();
    const plan = buildStRestorePlan([{ path: 'settings.json' }]);
    const fetchFn = fakeFetch({
      [ST_ENDPOINTS.settingsGet]: ok({ settings: JSON.stringify({ other: 'keep', theme: 'light' }) }),
    });

    const report = await executeStItemRestore(plan, {
      fetchFn,
      csrfToken: 'tok',
      readEntry: (path) => entries[path],
    });

    expect(fetchFn.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${ST_ENDPOINTS.settingsGet}`,
      `POST ${ST_ENDPOINTS.settingsSave}`,
    ]);
    // 合并结果：本机独有 other 保留，包内 theme 覆盖
    const posted = fetchFn.calls[1].body;
    expect(posted.other).toBe('keep');
    expect(posted.theme).toBe('dark');
    expect(report.settings.merged).toBe(true);
    expect(report.settings.keys).toEqual(expect.arrayContaining(['theme', 'user_name', 'nested']));
    expect(report.counts.restored).toBe(1);
    expect(report.counts.failed).toBe(0);
  });

  it('CSRF 头逐请求附带（缺 token 时不伪造空头）', async () => {
    const entries = sampleEntries();
    const a = fakeFetch({ [ST_ENDPOINTS.settingsGet]: ok({ settings: '{"x":1}' }) });
    await executeStItemRestore(buildStRestorePlan([{ path: 'settings.json' }]), {
      fetchFn: a, csrfToken: 'tok', readEntry: (p) => entries[p],
    });
    expect(a.calls[0].headers[ST_CSRF_HEADER]).toBe('tok');
    expect(a.calls[1].headers[ST_CSRF_HEADER]).toBe('tok');

    const b = fakeFetch({ [ST_ENDPOINTS.settingsGet]: ok({ settings: '{"x":1}' }) });
    await executeStItemRestore(buildStRestorePlan([{ path: 'settings.json' }]), {
      fetchFn: b, readEntry: (p) => entries[p],
    });
    expect(b.calls[0].headers[ST_CSRF_HEADER]).toBeUndefined();
  });

  it('读不到本机现值时**拒绝写入**（宁可失败，也不清空用户设置）', async () => {
    const entries = sampleEntries();
    const fetchFn = fakeFetch({
      [ST_ENDPOINTS.settingsGet]: { ok: true, status: 200, json: async () => ({}), text: async () => '{}' },
    });
    const report = await executeStItemRestore(buildStRestorePlan([{ path: 'settings.json' }]), {
      fetchFn, readEntry: (p) => entries[p],
    });
    expect(fetchFn.calls.map((c) => c.url)).toEqual([ST_ENDPOINTS.settingsGet]); // 一次 save 都没有
    expect(report.counts.failed).toBe(1);
    expect(report.counts.restored).toBe(0);
    expect(report.failed[0].error).toMatch(/拒绝整文件覆盖/);
  });

  it('settings 包内值非对象时拒绝（防止把字符串当整文件覆盖）', async () => {
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(buildStRestorePlan([{ path: 'settings.json' }]), {
      fetchFn, readEntry: () => enc('"just-a-string"'),
    });
    expect(fetchFn.calls).toHaveLength(0);
    expect(report.counts.failed).toBe(1);
    expect(report.failed[0].reason).toBe(ITEM_FAIL_REASONS.BAD_PAYLOAD);
  });
});

describe('executeStItemRestore · 各端点真实载荷', () => {
  it('角色卡走 multipart 字段 avatar + file_type + preserved_name', async () => {
    const plan = buildStRestorePlan([{ path: 'characters/Alice.png' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => new Uint8Array([1, 2, 3]) });
    const call = fetchFn.calls[0];
    expect(call.url).toBe(ST_ENDPOINTS.charactersImport);
    expect(call.method).toBe('POST');
    expect(call.body.file_type).toBe('png');
    expect(call.body.preserved_name).toBe('Alice.png');
    expect(typeof call.body.avatar).not.toBe('undefined');
  });

  it('聊天走 chats/save：avatar_url + file_name + chat 数组（逐行解析）', async () => {
    const plan = buildStRestorePlan([{ path: 'chats/Alice/2026-01-01.jsonl' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, {
      fetchFn,
      readEntry: () => enc('{"name":"Alice","mes":"hi"}\n{"name":"User","mes":"yo"}'),
    });
    const body = fetchFn.calls[0].body;
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.chatsSave);
    expect(body.avatar_url).toBe('Alice.png');
    expect(body.file_name).toBe('2026-01-01');
    expect(body.chat).toHaveLength(2);
    expect(body.chat[1].mes).toBe('yo');
  });

  it('聊天内坏行报错并指名行号（不静默丢消息）', async () => {
    const plan = buildStRestorePlan([{ path: 'chats/Alice/a.jsonl' }]);
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(plan, {
      fetchFn, readEntry: () => enc('{"ok":1}\nnot-json\n'),
    });
    expect(fetchFn.calls).toHaveLength(0);
    expect(report.counts.failed).toBe(1);
    expect(report.failed[0].error).toMatch(/第 2 行/);
  });

  it('世界书走 worldinfo/edit：{name, data:{entries}}', async () => {
    const plan = buildStRestorePlan([{ path: 'worlds/Lore.json' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, {
      fetchFn, readEntry: () => json({ entries: { 0: { uid: 0 } } }),
    });
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.worldinfoEdit);
    expect(fetchFn.calls[0].body.name).toBe('Lore');
    expect(fetchFn.calls[0].body.data.entries).toBeTruthy();
  });

  it('世界书缺 entries 时本地即拒（不把 ST 的 400 当成功）', async () => {
    const plan = buildStRestorePlan([{ path: 'worlds/Bad.json' }]);
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(plan, { fetchFn, readEntry: () => json({ nope: 1 }) });
    expect(fetchFn.calls).toHaveLength(0);
    expect(report.counts.failed).toBe(1);
    expect(report.failed[0].error).toMatch(/entries/);
  });

  it('群组走 groups/edit 且强制补齐 id', async () => {
    const plan = buildStRestorePlan([{ path: 'groups/1700000000000.json' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => json({ name: 'Party' }) });
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.groupsEdit);
    expect(fetchFn.calls[0].body.id).toBe('1700000000000');
  });

  it('主题把整份内容作为 body 并补 name（服务端按 body.name 命名）', async () => {
    const plan = buildStRestorePlan([{ path: 'themes/Warm.json' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => json({ main_text: '#fff' }) });
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.themesSave);
    expect(fetchFn.calls[0].body.name).toBe('Warm');
    expect(fetchFn.calls[0].body.main_text).toBe('#fff');
  });

  it('预设携带计划层反查出的 apiId', async () => {
    const plan = buildStRestorePlan([{ path: 'OpenAI Settings/MyPreset.json' }]);
    expect(plan.ops[0].meta.apiId).toBe('openai');
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => json({ temperature: 0.7 }) });
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.presetsSave);
    expect(fetchFn.calls[0].body.apiId).toBe('openai');
    expect(fetchFn.calls[0].body.name).toBe('MyPreset');
  });

  it('人物设定图走 base64 JSON + format + ch_name', async () => {
    const plan = buildStRestorePlan([{ path: 'user/images/Alice/sprite.png' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => new Uint8Array([65, 66]) });
    const body = fetchFn.calls[0].body;
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.imagesUpload);
    expect(body.format).toBe('png');
    expect(body.filename).toBe('sprite');
    expect(body.ch_name).toBe('Alice');
    expect(body.image).toBe(btoa('AB'));
  });

  it('用户头像带 overwrite_name（保原名）', async () => {
    const plan = buildStRestorePlan([{ path: 'User Avatars/me.png' }]);
    const fetchFn = fakeFetch();
    await executeStItemRestore(plan, { fetchFn, readEntry: () => new Uint8Array([1]) });
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.avatarsUpload);
    expect(fetchFn.calls[0].body.overwrite_name).toBe('me.png');
  });
});

describe('executeStItemRestore · 诚实汇报（跳过 / 失败 / 不中断）', () => {
  it('计划层 skipped 原样进报告并带中文原因', async () => {
    const plan = buildStRestorePlan([
      { path: 'assets/bgm/theme.mp3' },
      { path: 'thumbnails/Alice.png' },
      { path: 'extensions/foo/index.js' },
    ]);
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(plan, { fetchFn, readEntry: () => null });
    expect(fetchFn.calls).toHaveLength(0);
    expect(report.counts.skipped).toBe(3);
    const reasons = report.skipped.map((s) => s.reason).sort();
    expect(reasons).toContain(ST_SKIP_REASONS.ASSET_NO_UPLOAD);
    expect(reasons).toContain(ST_SKIP_REASONS.DERIVED_CACHE);
    expect(reasons).toContain(ST_SKIP_REASONS.EXTENSION_NEEDS_GIT);
    for (const item of report.skipped) {
      expect(item.reasonText).toBeTruthy();
      expect(item.source).toBe('plan');
    }
  });

  it('单条失败不中断整批（G-20）：后续条目照常执行', async () => {
    const plan = buildStRestorePlan([
      { path: 'characters/Alice.png' },
      { path: 'themes/Good.json' },
    ]);
    const fetchFn = fakeFetch({
      [ST_ENDPOINTS.charactersImport]: httpFail(500, 'boom'),
    });
    const report = await executeStItemRestore(plan, {
      fetchFn,
      readEntry: (p) => (p.endsWith('.png') ? new Uint8Array([1]) : json({ name: 'Good' })),
    });
    expect(fetchFn.calls).toHaveLength(2); // 两条都发过
    expect(report.counts.failed).toBe(1);
    expect(report.counts.restored).toBe(1);
    expect(report.failed[0].statusCode).toBe(500);

    // 逐类目计数与实际一致
    expect(report.byCategory[ST_RESTORE_CATEGORIES.CHARACTERS].failed).toBe(1);
    expect(report.byCategory[ST_RESTORE_CATEGORIES.THEMES].restored).toBe(1);
  });

  it('读不到字节时如实记 failed（不假装成功）', async () => {
    const plan = buildStRestorePlan([{ path: 'characters/Alice.png' }]);
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(plan, { fetchFn, readEntry: () => null });
    expect(fetchFn.calls).toHaveLength(0);
    expect(report.counts.failed).toBe(1);
    expect(report.failed[0].reason).toBe(ITEM_FAIL_REASONS.MISSING_BYTES);
  });

  it('缺 readEntry 时批量失败但**不静默**（每条都进 failed）', async () => {
    const plan = buildStRestorePlan([{ path: 'characters/A.png' }, { path: 'themes/T.json' }]);
    const report = await executeStItemRestore(plan, { fetchFn: fakeFetch() });
    expect(report.counts.failed).toBe(2);
    expect(report.failed.every((f) => f.reason === ITEM_FAIL_REASONS.MISSING_BYTES)).toBe(true);
  });

  it('取消后剩余条目记 skipped 且 aborted=true', async () => {
    const controller = new AbortController();
    const plan = buildStRestorePlan([
      { path: 'characters/A.png' },
      { path: 'characters/B.png' },
      { path: 'characters/C.png' },
    ]);
    const fetchFn = fakeFetch({
      [ST_ENDPOINTS.charactersImport]: async () => {
        controller.abort();
        const err = new Error('已取消');
        err.name = 'AbortError';
        throw err;
      },
    });
    const report = await executeStItemRestore(plan, {
      fetchFn, signal: controller.signal, readEntry: () => new Uint8Array([1]),
    });
    expect(report.aborted).toBe(true);
    expect(report.counts.failed).toBe(0);
    expect(report.counts.skipped).toBe(3); // 第 1 条按取消记 skipped，后两条未执行
    expect(fetchFn.calls).toHaveLength(1);
  });

  it('onProgress 逐条回调，done 单调递增到 total', async () => {
    const plan = buildStRestorePlan([
      { path: 'characters/A.png' },
      { path: 'themes/T.json' },
      { path: 'QuickReplies/Q.json' },
    ]);
    const seen = [];
    await executeStItemRestore(plan, {
      fetchFn: fakeFetch(),
      readEntry: (p) => (p.endsWith('.png') ? new Uint8Array([1]) : json({ name: 'x' })),
      onProgress: (p) => seen.push(p),
    });
    expect(seen).toHaveLength(3);
    expect(seen.map((s) => s.done)).toEqual([1, 2, 3]);
    expect(seen.every((s) => s.total === 3)).toBe(true);
  });

  it('依赖端点失败只产生软提示，不硬跳过依赖条目', async () => {
    const plan = buildStRestorePlan([
      { path: 'characters/A.png' },
      { path: 'chats/A/c.jsonl' },
    ]);
    const fetchFn = fakeFetch({ [ST_ENDPOINTS.charactersImport]: httpFail(500, 'x') });
    const report = await executeStItemRestore(plan, {
      fetchFn,
      readEntry: (p) => (p.endsWith('.png') ? new Uint8Array([1]) : enc('{"mes":"hi"}\n')),
    });
    expect(fetchFn.calls.map((c) => c.url)).toEqual([
      ST_ENDPOINTS.charactersImport,
      ST_ENDPOINTS.chatsSave,
    ]);
    expect(report.counts.restored).toBe(1);
    expect(report.dependencyWarnings).toHaveLength(1);
    expect(report.dependencyWarnings[0].missing).toBe(ST_ENDPOINTS.charactersImport);
  });
});

describe('executeStItemRestore · secrets 只能写不能读回', () => {
  it('逐条写 active 值，并显式标注不可回读校验', async () => {
    const plan = buildStRestorePlan([{ path: 'secrets.json' }]);
    const fetchFn = fakeFetch();
    const report = await executeStItemRestore(plan, {
      fetchFn,
      readEntry: () => json({
        api_key_openai: [
          { id: 'a', value: 'old', active: false },
          { id: 'b', value: 'new', active: true, label: 'main' },
        ],
      }),
    });
    expect(fetchFn.calls).toHaveLength(1);
    expect(fetchFn.calls[0].url).toBe(ST_ENDPOINTS.secretsWrite);
    expect(fetchFn.calls[0].body).toEqual({ key: 'api_key_openai', value: 'new', label: 'main' });
    expect(report.secrets.written).toBe(1);
    expect(report.secrets.readable).toBe(false);
    expect(report.restored[0].note).toMatch(/不可回读/);
  });

  it('无明文值的 key 记 skipped（不虚报写入数）', async () => {
    const plan = buildStRestorePlan([{ path: 'secrets.json' }]);
    const report = await executeStItemRestore(plan, {
      fetchFn: fakeFetch(),
      readEntry: () => json({ only_key: [{ id: 'a', active: true }] }),
    });
    expect(report.secrets.written).toBe(0);
    expect(report.counts.skipped).toBe(1);
  });
});

describe('ST_ITEM_RESTORE_SUPPORT · 能力自述与 HOST_MATRIX 同源', () => {
  it('明确申报 bulkRestore:false / itemRestore:true / 不需 admin', () => {
    expect(ST_ITEM_RESTORE_SUPPORT.bulkRestore).toBe(false);
    expect(ST_ITEM_RESTORE_SUPPORT.itemRestore).toBe(true);
    expect(ST_ITEM_RESTORE_SUPPORT.requiresAdmin).toBe(false);
    expect(Object.isFrozen(ST_ITEM_RESTORE_SUPPORT)).toBe(true);
  });

  it('完整可回灌类目覆盖审计确认的 12 类；不支持项必须给中文原因', () => {
    expect(ST_ITEM_RESTORE_SUPPORT.fullCategories).toHaveLength(12);
    for (const label of Object.values(ST_ITEM_RESTORE_SUPPORT.unsupportedCategories)) {
      expect(typeof label).toBe('string');
      expect(label.length).toBeGreaterThan(0);
    }
    expect(ST_ITEM_RESTORE_SUPPORT.conditionalCategories)
      .toEqual([ST_RESTORE_CATEGORIES.SETTINGS, ST_RESTORE_CATEGORIES.SECRETS]);
  });
});

describe('内部判据 · 路径与编码', () => {
  it('stemOf 先去目录再剥扩展名（端点用主干当名字）', () => {
    expect(__internals.extOf('a/b/c.PNG')).toBe('png');
    expect(__internals.extOf('noext')).toBe('');
    expect(__internals.stemOf('a/b/c.json')).toBe('c');
    expect(__internals.stemOf('c.json')).toBe('c');
    expect(__internals.baseOf('a/b/c.json')).toBe('c.json');
    expect(__internals.parentOf('a/b/c.json')).toBe('a/b');
    expect(__internals.parentOf('c.json')).toBe('');
  });

  it('bytesToBase64 处理大数组不爆栈（32 KiB 边界）', () => {
    const bytes = new Uint8Array(0x8000 + 7).fill(65);
    expect(() => __internals.bytesToBase64(bytes)).not.toThrow();
    // [65,66] 是 ASCII "AB"，其 base64 为 "QUI="（btoa 语义，不是直接把字节当字符）
    expect(__internals.bytesToBase64(new Uint8Array([65, 66]))).toBe(btoa('AB'));
    expect(__internals.bytesToBase64(new Uint8Array(0))).toBe('');
  });

  it('未知 kind 显式报 unknown-kind（不静默成功）', async () => {
    const report = await executeStItemRestore(
      [{ category: 'x', kind: 'not-a-kind', endpoint: '/x', path: 'x.json' }],
      { fetchFn: fakeFetch(), readEntry: () => json({}) },
    );
    expect(report.counts.failed).toBe(1);
    expect(report.failed[0].reason).toBe(ITEM_FAIL_REASONS.UNKNOWN_KIND);
    expect(report.failed[0].status).toBe(ITEM_STATUS.FAILED);
  });

  it('默认 makeForm 在没有 FormData 时明确报错而非静默降级', async () => {
    const saved = globalThis.FormData;
    try {
      // 故意只在调用期删除，避免影响其它用例的模块级缓存
      globalThis.FormData = undefined;
      const report = await executeStItemRestore(buildStRestorePlan([{ path: 'characters/A.png' }]), {
        fetchFn: fakeFetch(), readEntry: () => new Uint8Array([1]),
      });
      expect(report.counts.failed).toBe(1);
      expect(report.failed[0].error).toMatch(/FormData/);
    } finally {
      globalThis.FormData = saved;
    }
  });
});

/* ─────────────── 接入层（host-bridge · restoreStItemsToHost） ─────────────── */
/*
 * 覆盖的是**桥接行为**，不是重复执行层断言：
 * - 只读中央目录生成计划（不把整包读进内存）；
 * - 执行时按需读字节，读不到即记 failed（不假成功）；
 * - 布局非 ST 摊平族时整体跳过、零写入请求；
 * - 互斥标志在成功与抛错两条路径上都复位（否则一次失败会永久锁死恢复入口）。
 */

/** 造一个真实 zip（走仓内 zipIo，避免用假 reader 自欺）。 */
async function makeZip(entries) {
  const writer = await zipIo.createWriter();
  for (const [name, text] of Object.entries(entries)) {
    await writer.add(name, new TextEncoder().encode(text));
  }
  const dest = await writer.close();
  // `close()` 返回 destination（BlobWriter），`getData()` 才是真正的 Blob。
  return dest && typeof dest.getData === 'function' ? await dest.getData() : dest;
}

/** 只拦 ST 私有端点，`csrf-token` 返回固定 token。 */
function stFetch(routes = {}) {
  const calls = [];
  const fn = vi.fn(async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    if (u.includes('csrf-token')) {
      return { ok: true, status: 200, json: async () => ({ token: 'tok' }), text: async () => '{"token":"tok"}' };
    }
    const handler = routes[u];
    if (handler) return handler;
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
  });
  fn.calls = calls;
  return fn;
}

/** 临时替换 globalThis.fetch 并在结束时恢复（无论断言是否抛错）。 */
async function withFetch(fetchFn, run) {
  const saved = globalThis.fetch;
  globalThis.fetch = fetchFn;
  try {
    return await run();
  } finally {
    globalThis.fetch = saved;
  }
}

describe('restoreStItemsToHost · 接入层', () => {
  it('只发计划内的端点请求，并按类目真实写入', async () => {
    const blob = await makeZip({
      'characters/Alice.png': 'PNGDATA',
      'worlds/Lore.json': JSON.stringify({ entries: { 0: { uid: 0 } } }),
      'assets/bgm/x.mp3': 'skipped-because-no-endpoint',
    });
    const fetchFn = stFetch();
    const out = await withFetch(fetchFn, () => restoreStItemsToHost(blob, { layout: 'st' }));
    expect(out.report.counts.restored).toBe(2);
    expect(out.report.counts.skipped).toBe(1); // assets 无上传端点
    const urls = fetchFn.calls.map((c) => c.url);
    expect(urls).toContain(ST_ENDPOINTS.charactersImport);
    expect(urls).toContain(ST_ENDPOINTS.worldinfoEdit);
    expect(urls.some((u) => u.includes('assets'))).toBe(false);
    expect(out.ok).toBe(true);
  });

  it('非 ST 摊平布局（tt）零写入：全部 skipped 且 ok:false', async () => {
    const blob = await makeZip({ 'characters/Alice.png': 'x' });
    const fetchFn = stFetch();
    const out = await withFetch(fetchFn, () => restoreStItemsToHost(blob, { layout: 'tt' }));
    expect(out.plan.ops).toHaveLength(0);
    expect(out.report.counts.skipped).toBe(1);
    expect(out.report.counts.restored).toBe(0);
    expect(fetchFn.calls.filter((c) => !c.url.includes('csrf-token'))).toHaveLength(0);
    expect(out.ok).toBe(false);
  });

  it('单条端点失败仍写其余条目，且 ok:false（不把部分成功报成成功）', async () => {
    const blob = await makeZip({
      'characters/Alice.png': 'x',
      'worlds/Lore.json': JSON.stringify({ entries: {} }),
    });
    const fetchFn = stFetch({
      [ST_ENDPOINTS.charactersImport]: {
        ok: false, status: 500, text: async () => 'boom', json: async () => null,
      },
    });
    const out = await withFetch(fetchFn, () => restoreStItemsToHost(blob, { layout: 'st' }));
    expect(out.report.counts.failed).toBe(1);
    expect(out.report.counts.restored).toBe(1);
    expect(out.ok).toBe(false);
  });

  it('互斥标志在成功路径上复位（可连续调用两次）', async () => {
    const blob = await makeZip({ 'worlds/Lore.json': JSON.stringify({ entries: {} }) });
    const out = await withFetch(stFetch(), async () => {
      await restoreStItemsToHost(blob, { layout: 'st' });
      return restoreStItemsToHost(blob, { layout: 'st' });
    });
    expect(out.report.counts.restored).toBe(1);
  });

  it('互斥标志在抛错路径上也复位（一次异常不得永久锁死恢复入口）', async () => {
    const out = await withFetch(stFetch(), async () => {
      await expect(restoreStItemsToHost(new Blob(['not-a-zip']), { layout: 'st' })).rejects.toBeTruthy();
      const blob = await makeZip({ 'worlds/Lore.json': JSON.stringify({ entries: {} }) });
      return restoreStItemsToHost(blob, { layout: 'st' });
    });
    expect(out.report.counts.restored).toBe(1);
  });

  it('多条目包：按路径索引逐条取字节，一条不丢（防 O(n²) 退化与漏读）', async () => {
    /* 12 条同类目条目：若 `readEntry` 每次重新遍历目录、或索引建错，这里会
       丢条目或读到同一条（表现为 restored 数不足 / 端点请求数不符）。 */
    const files = {};
    for (let i = 0; i < 12; i += 1) {
      files[`themes/T${String(i).padStart(2, '0')}.json`] = JSON.stringify({ name: `T${i}`, idx: i });
    }
    const blob = await makeZip(files);
    const fetchFn = stFetch();
    const out = await withFetch(fetchFn, () => restoreStItemsToHost(blob, { layout: 'st' }));

    expect(out.report.counts.restored).toBe(12);
    expect(out.report.counts.failed).toBe(0);
    const themeCalls = fetchFn.calls.filter((c) => c.url === ST_ENDPOINTS.themesSave);
    expect(themeCalls).toHaveLength(12);
    // 每条请求必须是**不同的**主题名（证明索引把每条都取到了，没有重复读同一条）
    const names = out.report.restored.map((r) => r.path).sort();
    expect(new Set(names).size).toBe(12);
  });
});

describe('hostRestoreMatrix · 三态分级（D-22）', () => {
  it('ST：无整包但有分项，粒度 category', () => {
    const m = hostRestoreMatrix('st');
    expect(m.bulkRestore).toBe(false);
    expect(m.itemRestore).toBe(true);
    expect(m.granularity).toBe('category');
    expect(m.supported).toBe(false); // 二元语义保持 = bulkRestore
    expect(m.reasonKey).toBe('restore.unsupported.st');
  });

  it('Luker：整包 + 分项都成立', () => {
    const m = hostRestoreMatrix('l');
    expect(m.bulkRestore).toBe(true);
    expect(m.itemRestore).toBe(true);
    expect(m.supported).toBe(true);
    expect(m.reasonKey).toBe('');
  });

  it('TT / PT：两者皆无，且原因键指向原生导入', () => {
    for (const host of ['tt', 'pt']) {
      const m = hostRestoreMatrix(host);
      expect(m.bulkRestore).toBe(false);
      expect(m.itemRestore).toBe(false);
      expect(m.reasonKey).toMatch(host);
    }
  });

  it('未知宿主 fail-closed：不猜能力', () => {
    const m = hostRestoreMatrix('whatever');
    expect(m.bulkRestore).toBe(false);
    expect(m.itemRestore).toBe(false);
    expect(m.known).toBe(false);
  });

  it('stItemRestoreCapability 与执行层自述同源', () => {
    const cap = stItemRestoreCapability();
    expect(cap.itemRestore).toBe(true);
    expect(cap.bulkRestore).toBe(false);
    expect(cap.requiresAdmin).toBe(false);
  });
});
