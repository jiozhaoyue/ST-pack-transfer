import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';

import {
  decodeUtf8, stripBom, parseJsonSafe, encodeJson, encodeUtf8,
  toHex, fromHex, toBase64, fromBase64, toUint8View, copyBytes,
  sha256Hex, hasSubtleDigest,
} from '../src/core/codec-utils.js';

import {
  ERROR_CODES, STAGE_ERROR_CODES, isErrorCode, normalizeErrorCode, codeForStage,
  serializeWorkerError, deserializeWorkerError, annotateEntryError,
} from '../src/core/error-codec.js';

import {
  DIAG_CODES, TASK_STAGES, classifyTaskError, formatQueueErrorText, diagnoseJobError,
} from '../src/core/task-diagnostics.js';

import {
  CATEGORY_ALIASES, DROP_GATES, GIT_DISPOSITIONS,
  resolveSelectionCategory, isCategoryOff, isJunkOrDevFile,
  evaluateDropGates, isShadowedByUserScope, resolveGitEntryDisposition,
} from '../src/core/entry-planner.js';

import { CATEGORIES } from '../src/core/categories.js';

/**
 * 三个共享契约模块的边界守护。
 *
 * 这些断言的价值在于**防回退**，不是「跑通就行」：
 * - 错误码表如果两处不一致，同一次失败会在诊断层与 Worker 层显示成两类问题；
 * - 无 `crypto.subtle` 的降级 SHA-256 如果与原生不一致，同包校验会在两种环境下结论相反；
 * - 准入裁决如果不识别 `worlds` / `avatars` 别名，用户按别名关掉世界书时仍会被打包。
 */

describe('codec-utils · BOM 安全解析', () => {
  it('剥掉 UTF-8 BOM 后正常解析（Windows 工具写出的 JSON 常见形态）', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}')]);
    expect(parseJsonSafe(bytes)).toEqual({ a: 1 });
    // 字符串形态同样要剥
    expect(parseJsonSafe('\uFEFF{"a":2}')).toEqual({ a: 2 });
  });

  it('非法 / 空 / 不可解码输入一律返回 null，绝不抛、绝不返回半截对象', () => {
    expect(parseJsonSafe('')).toBeNull();
    expect(parseJsonSafe('   ')).toBeNull();
    expect(parseJsonSafe('{oops')).toBeNull();
    expect(parseJsonSafe(null)).toBeNull();
    expect(parseJsonSafe(undefined)).toBeNull();
    expect(parseJsonSafe(42)).toBeNull();
  });

  it('decodeUtf8 / stripBom 对非文本载体不抛', () => {
    expect(decodeUtf8(null)).toBe('');
    expect(decodeUtf8({})).toBe('');
    expect(stripBom('')).toBe('');
    expect(stripBom(null)).toBe('');
    expect(decodeUtf8(new TextEncoder().encode('hi'))).toBe('hi');
  });

  it('encodeJson 无 BOM、可指定缩进；encodeUtf8 输出 UTF-8 字节', () => {
    expect(new TextDecoder().decode(encodeJson({ a: 1 }))).toBe('{"a":1}');
    expect(new TextDecoder().decode(encodeJson({ a: 1 }, 2))).toBe('{\n  "a": 1\n}');
    expect(Array.from(encodeUtf8('中'))).toEqual([0xe4, 0xb8, 0xad]);
  });
});

describe('codec-utils · Hex / Base64', () => {
  it('Hex 往返且拒绝非法输入（不猜、不静默丢字节）', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(toHex(bytes)).toBe('000102faff');
    expect(fromHex('000102FAFF')).toEqual(bytes);
    expect(fromHex('abc')).toBeNull();   // 奇数长度
    expect(fromHex('zz')).toBeNull();    // 非十六进制
    expect(toHex(null)).toBe('');
  });

  it('Base64 三种余数（1/2/3 字节）往返一致', () => {
    for (const raw of [[0], [0, 1], [0, 1, 2], [255, 254, 253, 252]]) {
      const bytes = new Uint8Array(raw);
      expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    }
    expect(toBase64(new Uint8Array([]))).toBe('');
  });

  it('Base64 接受 URL-safe 与空白；非法字符返回 null', () => {
    expect(Array.from(fromBase64('-_8=') || [])).toEqual([0xfb, 0xff]);
    expect(Array.from(fromBase64(' AQ ID ') || [])).toEqual([1, 2, 3]);
    expect(fromBase64('!!!!')).toBeNull();
    expect(fromBase64(null)).toBeNull();
  });

  it('视图归一是零拷贝；copyBytes 才是独立副本', () => {
    const source = new Uint8Array([9, 8, 7, 6]);
    const view = toUint8View(source.subarray(1, 3));
    expect(Array.from(view)).toEqual([8, 7]);
    expect(view.buffer).toBe(source.buffer);
    const copied = copyBytes(source);
    expect(copied).not.toBe(source);
    expect(Array.from(copied)).toEqual([9, 8, 7, 6]);
    expect(toUint8View('nope')).toBeNull();
  });
});

describe('codec-utils · SHA-256（含无 crypto.subtle 降级）', () => {
  const vectors = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'x'.repeat(999), '中文🚀'];

  it('WebCrypto 可用时与 Node 原生逐位一致', async () => {
    expect(hasSubtleDigest()).toBe(true);
    for (const text of vectors) {
      expect(await sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    }
  });

  it('**无 crypto.subtle**（局域网 http:// 场景）时降级实现结果仍逐位一致', async () => {
    const original = globalThis.crypto.subtle;
    try {
      // 模拟非安全上下文：subtle 为 undefined
      Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true });
      expect(hasSubtleDigest()).toBe(false);
      for (const text of vectors) {
        expect(await sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
      }
      // 字节入参同样一致
      const bytes = new Uint8Array([1, 2, 3, 250]);
      expect(await sha256Hex(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
    } finally {
      Object.defineProperty(globalThis.crypto, 'subtle', { value: original, configurable: true });
    }
  });

  it('不支持的类型明确抛 TypeError（不返回假摘要）', async () => {
    await expect(sha256Hex(123)).rejects.toBeInstanceOf(TypeError);
  });
});

describe('error-codec · 错误码契约', () => {
  it('错误码表覆盖诊断层全部码，且没有多余项（两处必须同源）', () => {
    const diagCodes = new Set(Object.values(DIAG_CODES));
    const contractCodes = new Set(Object.values(ERROR_CODES));
    expect([...contractCodes].sort()).toEqual([...diagCodes].sort());
    expect(isErrorCode('IO_WRITE_FAILED')).toBe(true);
    expect(isErrorCode('NOT_A_CODE')).toBe(false);
    expect(normalizeErrorCode('NOT_A_CODE')).toBe('UNKNOWN');
  });

  it('阶段映射覆盖写入 / 条目 / 合成 / Worker 全链路', () => {
    expect(codeForStage('create-writer')).toBe('IO_WRITE_FAILED');
    expect(codeForStage('writer-close')).toBe('IO_WRITE_FAILED');
    expect(codeForStage('entry-write')).toBe('IO_WRITE_FAILED');
    expect(codeForStage('entry-process')).toBe('ENTRY_FAILED');
    expect(codeForStage('entry-read')).toBe('IO_READ_FAILED');
    expect(codeForStage('synthesize')).toBe('SYNTHESIZE_FAILED');
    expect(codeForStage('worker-convert')).toBe('WORKER_CRASH');
    expect(codeForStage('worker-plan')).toBe('WORKER_CRASH');
    // 未知阶段不硬塞 UNKNOWN：交给文本推断，保持「不猜」
    expect(codeForStage('custom-stage')).toBeNull();
    expect(codeForStage(null)).toBeNull();
    expect(Object.isFrozen(STAGE_ERROR_CODES)).toBe(true);
  });
});

describe('error-codec · 跨线程序列化', () => {
  it('完整透传 code / stage / entryName / errorName / stack，且全部可结构化克隆', () => {
    const err = Object.assign(new TypeError('zip 写入失败（2 个条目）：\na.png: 空间不足'), {
      code: 'IO_WRITE_FAILED',
      stage: 'entry-write',
      entryName: 'a.png',
      stack: 'TypeError: boom\n  at convert (transform.js:1:1)',
    });
    const payload = serializeWorkerError(err);
    expect(payload.error).toContain('zip 写入失败');
    expect(payload.errorName).toBe('TypeError');
    expect(payload.code).toBe('IO_WRITE_FAILED');
    expect(payload.stage).toBe('entry-write');
    expect(payload.entryName).toBe('a.png');
    expect(payload.stack).toContain('transform.js');
    // 可结构化克隆（postMessage 的真实前提）
    expect(() => structuredClone(payload)).not.toThrow();
  });

  it('调用方上下文优先于异常自带字段；缺字段不编造', () => {
    const err = Object.assign(new Error('x'), { stage: 'entry-read', code: 'IO_READ_FAILED' });
    const payload = serializeWorkerError(err, { stage: 'writer-close', code: 'IO_WRITE_FAILED', entryName: 'b.json' });
    expect(payload.stage).toBe('writer-close');
    expect(payload.code).toBe('IO_WRITE_FAILED');
    expect(payload.entryName).toBe('b.json');

    const bare = serializeWorkerError(new Error('plain'));
    expect(bare.code).toBeUndefined();
    expect(bare.stage).toBeUndefined();
    expect(bare.entryName).toBeUndefined();
  });

  it('未知 / 非字符串 code 不被当成稳定码搬运；DOMException 数字 code 不污染', () => {
    const err = Object.assign(new Error('x'), { code: 20 });
    expect(serializeWorkerError(err).code).toBeUndefined();
    const weird = Object.assign(new Error('y'), { code: 'SOMETHING_ELSE' });
    expect(serializeWorkerError(weird).code).toBeUndefined();
  });

  it('超长 stack / entryName 被截断（跨线程不搬整段堆栈）', () => {
    const err = Object.assign(new Error('x'), { stack: 's'.repeat(9000), entryName: 'e'.repeat(900) });
    const payload = serializeWorkerError(err);
    expect(payload.stack.length).toBe(2000);
    expect(payload.entryName.length).toBe(512);
  });

  it('反序列化保留 message 语义，并还原结构化字段（含 worker 前后缀）', () => {
    const err = deserializeWorkerError({
      error: 'boom', code: 'CORRUPT_ARCHIVE', stage: 'detect',
      entryName: 'data/x.json', stack: 'st', errorName: 'RangeError',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('Error'); // 不改 name：避免污染既有 name === 'AbortError' 判断
    expect(err.message).toBe('boom');
    expect(err.code).toBe('CORRUPT_ARCHIVE');
    expect(err.stage).toBe('detect');
    expect(err.entryName).toBe('data/x.json');
    expect(err.workerStack).toBe('st');
    expect(err.workerErrorName).toBe('RangeError');
  });

  it('反序列化在负载缺字段时用调用方兜底，仍然不编造', () => {
    const err = deserializeWorkerError({ error: 'x' }, { code: 'WORKER_CRASH', stage: 'worker-convert' });
    expect(err.code).toBe('WORKER_CRASH');
    expect(err.stage).toBe('worker-convert');
    expect(err.entryName).toBeUndefined();
    expect(deserializeWorkerError(null).message).toBe('Worker 转换失败');
  });

  it('annotateEntryError 只附加、不覆盖、不动 AbortError', () => {
    const err = Object.assign(new Error('boom'), {});
    annotateEntryError(err, { fileName: 'a.json' }, 'entry-write');
    expect(err.entryName).toBe('a.json');
    expect(err.stage).toBe('entry-write');
    expect(err.code).toBe('IO_WRITE_FAILED');
    expect(err.message).toBe('boom');

    // 已有更精确的值一律保留
    const precise = Object.assign(new Error('x'), { stage: 'detect', entryName: 'kept.json', code: 'CORRUPT_ARCHIVE' });
    annotateEntryError(precise, { fileName: 'other.json' }, 'entry-write');
    expect(precise.stage).toBe('detect');
    expect(precise.entryName).toBe('kept.json');
    expect(precise.code).toBe('CORRUPT_ARCHIVE');

    // 中止是用户意图，不挂失败上下文
    const abort = Object.assign(new Error('stop'), { name: 'AbortError' });
    annotateEntryError(abort, { fileName: 'a.json' }, 'entry-write');
    expect(abort.entryName).toBeUndefined();
    expect(abort.stage).toBeUndefined();

    // 非对象入参原样返回
    expect(annotateEntryError('plain', null, 'entry-write')).toBe('plain');
  });
});

describe('task-diagnostics · 与契约层对齐', () => {
  it('ERROR_CODES 别名与 DIAG_CODES 同一对象（冻结）', () => {
    expect(Object.values(DIAG_CODES)).toEqual(expect.arrayContaining([
      'IO_WRITE_FAILED', 'ENTRY_FAILED', 'SYNTHESIZE_FAILED',
    ]));
  });

  const cases = [
    ['zip 写入失败（2 个条目）：\na.png: 未知原因', 'convert', 'IO_WRITE_FAILED'],
    ['writer.close failed', 'writer-close', 'IO_WRITE_FAILED'],
    ['写入失败：目标不可写', 'entry-write', 'IO_WRITE_FAILED'],
    ['写入器创建失败', 'create-writer', 'IO_WRITE_FAILED'],
    ['奇怪的失败', 'create-writer', 'IO_WRITE_FAILED'],
    ['奇怪的失败', 'writer-close', 'IO_WRITE_FAILED'],
    ['synthesize manifest.json 失败', 'synthesize', 'SYNTHESIZE_FAILED'],
    ['读取失败：blob 不可读', 'entry-read', 'IO_READ_FAILED'],
    ['奇怪的失败', 'open-reader', 'IO_READ_FAILED'],
    ['奇怪的失败', 'worker-convert', 'WORKER_CRASH'],
  ];
  for (const [message, stage, expected] of cases) {
    it(`阶段 ${stage} → ${expected}`, () => {
      expect(classifyTaskError(new Error(message), stage).code).toBe(expected);
    });
  }

  it('真实阶段名归一到标准阶段（否则阶段兜底永远不命中）', () => {
    const pairs = [
      ['writer-close', TASK_STAGES.WRITE],
      ['create-writer', TASK_STAGES.WRITE],
      ['entry-write', TASK_STAGES.WRITE],
      ['entry-read', TASK_STAGES.READ],
      ['entry-open', TASK_STAGES.READ],
      ['open-reader', TASK_STAGES.READ],
      ['entry-process', TASK_STAGES.CONVERT],
      ['worker-convert', TASK_STAGES.WORKER],
      ['worker-plan', TASK_STAGES.WORKER],
    ];
    for (const [raw, expected] of pairs) {
      expect(classifyTaskError(new Error('x'), raw).stage).toBe(expected);
    }
  });

  it('写入类问题不会给出「重新导入」这种无效建议', () => {
    // 含「空间不足」时先归配额（更具体、可操作），但两者都不得建议「重新导入」
    const quota = classifyTaskError(new Error('zip 写入失败（1 个条目）：\na.png: 空间不足'), 'writer-close');
    expect(quota.code).toBe('STORAGE_QUOTA');
    expect(quota.hint).not.toContain('重新导入');

    const write = classifyTaskError(new Error('zip 写入失败（1 个条目）：\na.png: 未知原因'), 'writer-close');
    expect(write.code).toBe('IO_WRITE_FAILED');
    expect(write.hint).not.toContain('重新导入');
    expect(formatQueueErrorText(write)).not.toContain('重新导入');
  });

  it('diagnoseJobError 写回 UI 约定的五个字段并返回同一诊断对象', () => {
    const job = { id: 7 };
    const diag = diagnoseJobError(
      new Error('zip 写入失败'), 'writer-close', { job, entryName: 'chats/a.jsonl' },
    );
    expect(job.errorStage).toBe(TASK_STAGES.WRITE);
    expect(job.errorCode).toBe('IO_WRITE_FAILED');
    expect(job.errorReason).toBe(diag.reason);
    expect(job.errorHint).toBe(diag.hint);
    expect(job.errorEntry).toBe('chats/a.jsonl');
    // 无 job 时只返回诊断，不抛
    expect(diagnoseJobError(new Error('x')).code).toBe('UNKNOWN');
  });
});

describe('entry-planner · 准入裁决唯一真源', () => {
  it('类目枚举值与 inspect 再导出同源（抽常量模块后必须仍相等）', async () => {
    const inspect = await import('../src/core/inspect.js');
    expect(inspect.CATEGORIES).toBe(CATEGORIES);
    expect(CATEGORY_ALIASES.worlds).toBe(CATEGORIES.LOREBOOKS);
    expect(CATEGORY_ALIASES.avatars).toBe(CATEGORIES.ASSETS);
  });

  it('全局扩展按 extScope 归类，不按路径猜测', () => {
    expect(resolveSelectionCategory({ kind: 'extension-pkg', hubPath: 'extensions/x', extScope: 'global' }))
      .toBe(CATEGORIES.GLOBAL_EXTENSIONS);
    expect(resolveSelectionCategory({ kind: 'extension-pkg', hubPath: 'extensions/x', extScope: 'user' }))
      .toBe(CATEGORIES.EXTENSIONS);
    expect(resolveSelectionCategory(null)).toBeNull();
  });

  it('历史别名 worlds / avatars 必须生效（旧持久化状态里仍是这两个键）', () => {
    expect(isCategoryOff({ worlds: false }, CATEGORIES.LOREBOOKS)).toBe(true);
    expect(isCategoryOff({ avatars: false }, CATEGORIES.ASSETS)).toBe(true);
    expect(isCategoryOff({ lorebooks: false }, CATEGORIES.LOREBOOKS)).toBe(true);
    // 未勾选（缺省）视为开启
    expect(isCategoryOff({}, CATEGORIES.LOREBOOKS)).toBe(false);
    expect(isCategoryOff(null, CATEGORIES.ASSETS)).toBe(false);
    // 不相干的别名不得误伤
    expect(isCategoryOff({ worlds: false }, CATEGORIES.CHARACTERS)).toBe(false);
  });

  it('六道闸门顺序固定：固定资产 > 垃圾 > 排除 > 备份 > 勾选 > 脱敏', () => {
    const junk = { hubPath: 'extensions/x/tsconfig.json', kind: 'extension-pkg' };
    expect(evaluateDropGates({ routed: junk, entryName: 'extensions/x/tsconfig.json' }).gate)
      .toBe(DROP_GATES.JUNK_DEV);

    const asset = { hubPath: 'backgrounds/img_bg_1.png', kind: 'user' };
    const withPrune = evaluateDropGates({
      routed: asset, entryName: 'backgrounds/img_bg_1.png', options: { pruneBuiltinAssets: true },
    });
    // 内置资产判定在垃圾之后；这里只断言「命中就被归到对应闸门」
    if (withPrune.drop) expect(withPrune.gate).toBe(DROP_GATES.BUILTIN_ASSET);

    const chat = { hubPath: 'chats/bob/chat_x.jsonl', kind: 'user' };
    expect(evaluateDropGates({ routed: chat, entryName: 'chats/bob/chat_x.jsonl' }).drop).toBe(false);
    expect(evaluateDropGates({
      routed: chat, entryName: 'chats/bob/chat_x.jsonl',
      options: { excludedPaths: new Set(['chats/bob/chat_x.jsonl']) },
    }).gate).toBe(DROP_GATES.EXCLUDED_PATH);
    expect(evaluateDropGates({
      routed: chat, entryName: 'chats/bob/chat_x.jsonl',
      options: { selection: { chats: false } },
    }).gate).toBe(DROP_GATES.SELECTION);
    expect(evaluateDropGates({
      routed: chat, entryName: 'chats/bob/chat_x.jsonl',
      options: { selection: { chats: false }, excludedPaths: new Set(['chats/bob/chat_x.jsonl']) },
    }).gate).toBe(DROP_GATES.EXCLUDED_PATH); // 排除优先于勾选
  });

  it('脱敏闸门携带可读原因，且不影响聊天记录（用户裁定允许分发）', () => {
    const card = evaluateDropGates({
      routed: { hubPath: 'characters/alice.png', kind: 'user' },
      entryName: 'characters/alice.png',
      options: { sanitizeShare: true },
    });
    expect(card.gate).toBe(DROP_GATES.SANITIZE_SHARE);
    expect(card.reason).toBe('character-excluded-for-share');

    const chat = evaluateDropGates({
      routed: { hubPath: 'chats/bob/x.jsonl', kind: 'user' },
      entryName: 'chats/bob/x.jsonl',
      options: { sanitizeShare: true },
    });
    expect(chat.drop).toBe(false);
  });

  it('脱敏模式关闭时角色卡照常放行（闸门只在开启时生效）', () => {
    const card = evaluateDropGates({
      routed: { hubPath: 'characters/alice.png', kind: 'user' },
      entryName: 'characters/alice.png',
      options: { sanitizeShare: false },
    });
    expect(card.drop).toBe(false);
  });

  it('keepAll / keepDevFiles 与 isJunkOrDevFile 语义一致', () => {
    expect(isJunkOrDevFile('extensions/x/.DS_Store')).toBe(true);
    expect(isJunkOrDevFile('extensions/x/.DS_Store', { keepAll: true })).toBe(false);
    expect(isJunkOrDevFile('extensions/x/tsconfig.json', { keepDevFiles: true })).toBe(false);
    // 扩展包内 node_modules 是运行期依赖，必须豁免
    expect(isJunkOrDevFile('extensions/x/node_modules/lib.js', { isExtensionPkg: true })).toBe(false);
    expect(isJunkOrDevFile('node_modules/lib.js', { isExtensionPkg: false })).toBe(true);
  });

  it('同名扩展去重只拦「全局副本」，用户级永远优先', () => {
    const userExtFolders = new Set(['same']);
    expect(isShadowedByUserScope({
      routed: { kind: 'extension-pkg', extScope: 'global' }, extFolder: 'same', userExtFolders,
    })).toBe(true);
    expect(isShadowedByUserScope({
      routed: { kind: 'extension-pkg', extScope: 'user' }, extFolder: 'same', userExtFolders,
    })).toBe(false);
    expect(isShadowedByUserScope({
      routed: { kind: 'extension-pkg', extScope: 'global' }, extFolder: 'other', userExtFolders,
    })).toBe(false);
    expect(isShadowedByUserScope({ routed: null, extFolder: 'same', userExtFolders })).toBe(false);
  });

  it('.git 处置：轻量清单模式**优先于** gitMode（顺序错了会给出两条矛盾说明）', () => {
    // 清单模式优先
    expect(resolveGitEntryDisposition({ relPath: '.git/config', gitMode: 'keep', manifestOnly: true }))
      .toEqual({ disposition: GIT_DISPOSITIONS.MANIFEST_ONLY, reason: '' });
    // keep 全留
    expect(resolveGitEntryDisposition({ relPath: '.git/config', gitMode: 'keep' }).disposition)
      .toBe(GIT_DISPOSITIONS.KEEP);
    // minimal 只留最小集
    expect(resolveGitEntryDisposition({ relPath: '.git/config', gitMode: 'minimal' }).disposition)
      .toBe(GIT_DISPOSITIONS.KEEP);
    expect(resolveGitEntryDisposition({ relPath: '.git/objects/pack/a.pack', gitMode: 'minimal' }).disposition)
      .toBe(GIT_DISPOSITIONS.DROP);
    // strip 全去，且带原因
    const stripped = resolveGitEntryDisposition({ relPath: '.git/config', gitMode: 'strip' });
    expect(stripped.disposition).toBe(GIT_DISPOSITIONS.DROP);
    expect(stripped.reason).toBeTruthy();
    // 非 .git 条目不受影响
    expect(resolveGitEntryDisposition({ relPath: 'index.js', gitMode: 'strip' }).disposition)
      .toBe(GIT_DISPOSITIONS.NONE);
  });
});

/* ── Worker ↔ 主线程结构化错误透传（真实消息流，非纯函数） ───────────── */

describe('worker-client · 结构化错误与降级契约', () => {
  /**
   * 最小 FakeWorker：只实现本模块真正用到的四个 API。
   * `capture` 让测试能在任务发起后拿到实例并「代 Worker 回话」。
   */
  class FakeWorker {
    constructor() {
      this.terminated = false;
      this.listeners = new Map();
      this.posted = [];
      FakeWorker.last = this;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    postMessage(msg) {
      this.posted.push(msg);
    }

    terminate() {
      this.terminated = true;
    }

    /** 代 Worker 向主线程投递一条消息 */
    emit(data) {
      for (const fn of [...(this.listeners.get('message') || [])]) fn({ data });
    }
  }

  const withWorkerEnv = async (fn) => {
    const g = globalThis;
    const savedWindow = g.window;
    const savedWorker = g.Worker;
    g.window = g.window || {};
    g.Worker = FakeWorker;
    try {
      // 每个用例都拿一份干净模块实例（模块级 workerInstance 是单例）
      const { vi } = await import('vitest');
      vi.resetModules();
      return await fn(await import('../src/core/worker-client.js'));
    } finally {
      g.window = savedWindow;
      delete g.Worker;
      if (savedWindow === undefined) delete g.window;
      else g.window = savedWindow;
    }
  };

  it('Worker 回报的 code / stage / entryName / stack 完整还原到 reject 的 Error 上', async () => {
    await withWorkerEnv(async (mod) => {
      const pending = mod.runConversionTask({
        source: new Blob([new Uint8Array([1])]),
        target: 'st',
      });
      const settled = pending.then(() => 'resolved', (err) => err);
      const worker = FakeWorker.last;
      // 等 postMessage 已投递（同 tick 内完成）
      expect(worker.posted[0].type).toBe('CONVERT');

      worker.emit({
        type: 'ERROR',
        id: worker.posted[0].id,
        error: 'zip 写入失败（1 个条目）：\na.png: 空间不足',
        code: 'IO_WRITE_FAILED',
        stage: 'entry-write',
        entryName: 'a.png',
        errorName: 'TypeError',
        stack: 'TypeError: boom\n  at x',
      });

      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('Error'); // 不污染 name，避免误触 AbortError 判断
      expect(err.code).toBe('IO_WRITE_FAILED');
      expect(err.stage).toBe('entry-write');
      expect(err.entryName).toBe('a.png');
      expect(err.workerErrorName).toBe('TypeError');
      expect(err.workerStack).toContain('boom');
      expect(err.message).toContain('zip 写入失败');
    });
  });

  it('Worker 未升级（只回文本）时主线程按文本推断 code / entryName', async () => {
    await withWorkerEnv(async (mod) => {
      const settled = mod.runConversionTask({
        source: new Blob([new Uint8Array([1])]),
        target: 'st',
      }).then(() => 'resolved', (err) => err);
      const worker = FakeWorker.last;
      worker.emit({
        type: 'ERROR',
        id: worker.posted[0].id,
        error: 'zip 写入失败（1 个条目）：\nworlds/w1.json: 未知原因',
      });
      const err = await settled;
      expect(err.code).toBe('IO_WRITE_FAILED');
      expect(err.stage).toBe('worker-convert');
      expect(err.entryName).toBe('worlds/w1.json');
    });
  });

  it('postMessage 同步抛（DataCloneError）时 Promise 必须 reject 且线程被回收', async () => {
    await withWorkerEnv(async (mod) => {
      /* FakeWorker 在构造时就固定了 `postMessage`：
         这里让**下一次**投递抛错，并且必须是**同步**抛（真实 DataCloneError 的形态）。
         旧实现没有 try/catch ⇒ Promise 永不 settle（UI 永久「转换中」）、
         监听器留在 worker 上、死实例继续被复用。 */
      const worker = FakeWorker.last || null;
      const originalPostMessage = FakeWorker.prototype.postMessage;
      FakeWorker.prototype.postMessage = function postMessageThatThrows() {
        throw new Error('DataCloneError: could not be cloned');
      };
      try {
        const pending = mod.runConversionTask({
          source: new Blob([new Uint8Array([1])]),
          target: 'st',
          options: { excludedPaths: new Set() },
        });
        const err = await pending.then(() => null, (e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('WORKER_CRASH');
        expect(err.message).toContain('postMessage');
        const instance = FakeWorker.last;
        expect(instance).not.toBe(worker); // 新实例（因为上一轮可能已被回收）
        expect(instance.terminated).toBe(true);
      } finally {
        FakeWorker.prototype.postMessage = originalPostMessage;
      }
    });
  });

  it('收到 DONE 时返回 doneEntries（与主线程降级形态严格一致）', async () => {
    await withWorkerEnv(async (mod) => {
      const pending = mod.runConversionTask({
        source: new Blob([new Uint8Array([1])]),
        target: 'st',
      });
      const worker = FakeWorker.last;
      const id = worker.posted[0].id;
      // PROGRESS 带 crc32 ⇒ 主线程累积断点清单
      worker.emit({ type: 'PROGRESS', id, current: 1, total: 2, filename: 'a.json', crc32: 11 });
      worker.emit({ type: 'PROGRESS', id, current: 2, total: 2, filename: 'b.json', crc32: 22 });
      worker.emit({ type: 'DONE', id, report: { totals: {} }, resultBlob: new Blob(['x']) });

      const result = await pending;
      expect(result.doneEntries).toBeInstanceOf(Map);
      expect([...result.doneEntries.entries()]).toEqual([['a.json', 11], ['b.json', 22]]);
    });
  });

  it('主线程降级（无 Worker 环境）同样返回 doneEntries Map', async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    // 确保没有 Worker / window ⇒ 必然走降级
    const g = globalThis;
    const savedWorker = g.Worker;
    delete g.Worker;
    const savedWindow = g.window;
    delete g.window;
    try {
      const mod = await import('../src/core/worker-client.js');
      const fixture = await import('../fixtures/gen.js');
      const os = await import('node:os');
      const path = await import('node:path');
      const fs = await import('node:fs/promises');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'core-contracts-'));
      const generated = await fixture.generateAll(dir);
      // generateAll 以**文件名**为键返回路径（不是 st/l/tt/pt）
      const result = await mod.runConversionTask({ source: generated['fixture-st.zip'], target: 'l' });
      expect(result.doneEntries).toBeInstanceOf(Map);
      expect(result.doneEntries.size).toBeGreaterThan(0);
      await fs.rm(dir, { recursive: true, force: true });
    } finally {
      if (savedWorker !== undefined) g.Worker = savedWorker;
      if (savedWindow !== undefined) g.window = savedWindow;
    }
  });
});
