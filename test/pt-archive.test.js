import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { zipIo } from '../src/core/zip-io.js';
import { detectLayout, LAYOUTS } from '../src/core/detect.js';
import {
  createPtNativeHubReader, classifyPtEntry, parsePtManifest,
  planPtNativeArchive, writePtNativeArchive, PT_PRIVATE_PREFIX,
} from '../src/core/pt-archive.js';
import { convert } from '../src/core/transform.js';
import { generateAll, ptEntries } from '../fixtures/gen.js';

const tmpDirs = [];

async function tmpDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-convert-pt-'));
  tmpDirs.push(dir);
  return dir;
}

async function zipFrom(entries, name = 'sample.zip') {
  const dir = await tmpDir();
  const outPath = path.join(dir, name);
  const writer = await zipIo.createWriter(outPath);
  for (const [entryName, data] of entries) {
    await writer.add(entryName, data);
  }
  await writer.close();
  return outPath;
}

async function readZip(zipPath) {
  const reader = await zipIo.openReader(zipPath);
  const out = new Map();
  try {
    for await (const entry of reader.entries()) {
      if (entry.isDirectory) {
        entry.skip();
        continue;
      }
      out.set(entry.fileName, Buffer.from(await entry.read()));
    }
  } finally {
    await reader.close();
  }
  return out;
}

async function reconstruct(zipPath) {
  const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: zipPath });
  const hub = new Map();
  for await (const entry of reader.entries()) {
    hub.set(entry.fileName, Buffer.from(await entry.read()));
  }
  return { hub, reader };
}

describe('pt-archive · 识别与校验', () => {
  it('detectLayout 把 PT 原生归档判为 pt-native', async () => {
    const zip = await zipFrom(ptEntries(), 'fixture-pt.zip');
    const result = await detectLayout(zip);
    expect(result.layout).toBe(LAYOUTS.PT_NATIVE);
  });

  it('classifyPtEntry 解析模块坐标（含 URL 编码 id）', () => {
    expect(classifyPtEntry('modules/characters/blobs/avatars/Fixture%20Character.png.bin')).toEqual({
      moduleId: 'characters',
      kind: 'blobs',
      collection: 'avatars',
      id: 'Fixture Character.png',
      ext: 'bin',
    });
    expect(classifyPtEntry('modules/chats/records/sessions/s1.json')).toMatchObject({
      moduleId: 'chats',
      kind: 'records',
      collection: 'sessions',
      id: 's1',
    });
    expect(classifyPtEntry('manifest.json')).toBeNull();
    expect(classifyPtEntry('data/default-user/settings.json')).toBeNull();
  });

  it('parsePtManifest 对非 PT / 版本不符作出区分', () => {
    expect(parsePtManifest(Buffer.from('{"format":"other"}'))).toBeNull();
    expect(() => parsePtManifest(Buffer.from('{"format":"pure-tavern-archive","schemaVersion":9}')))
      .toThrow(/版本/);
  });
});

describe('pt-archive · 重建为 hub 布局', () => {
  it('八类模块逐条落位为 ST 摊平用户目录条目', async () => {
    const zip = await zipFrom(ptEntries(), 'fixture-pt.zip');
    const { hub } = await reconstruct(zip);

    // characters：avatars blob（带卡 PNG）直接作为 ST 角色卡
    expect(hub.has('characters/Fixture Character.png')).toBe(true);
    // chats：sessions + messages 合成 jsonl
    const chat = hub.get('chats/Fixture Character/2026-09-01.jsonl').toString('utf8');
    const lines = chat.split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]).character_name).toBe('Fixture Character');
    expect(JSON.parse(lines[1]).mes).toBe('hello');
    expect(JSON.parse(lines[2]).mes).toBe('world');
    // world-books
    expect(JSON.parse(hub.get('worlds/fixture-world.json').toString('utf8')).entries['0'].content)
      .toBe('fixture lore');
    // presets
    expect(JSON.parse(hub.get('OpenAI Settings/fixture-preset.json').toString('utf8')).temperature)
      .toBe(1.0);
    // singletons
    expect(JSON.parse(hub.get('settings.json').toString('utf8')).fixtureMarker).toBe('st-settings');
    expect(JSON.parse(hub.get('secrets.json').toString('utf8')).api_key_openai)
      .toBe('fixture-secret-do-not-leak');
    // assets：blob 按 legacyPath 落位
    expect(hub.has('User Avatars/fixture-avatar.png')).toBe(true);
  });

  it('不把 PT 内部条目（manifest / records 索引）泄漏进 hub', async () => {
    const zip = await zipFrom(ptEntries(), 'fixture-pt.zip');
    const { hub } = await reconstruct(zip);
    for (const name of hub.keys()) {
      expect(name.startsWith('modules/')).toBe(false);
      expect(name).not.toBe('manifest.json');
    }
  });

  it('sha256 不符 ⇒ 抛错，不产出残缺包', async () => {
    const entries = ptEntries().map(([name, data]) => (
      name === 'modules/settings/records/documents/current.json'
        ? [name, Buffer.from('{"tampered":true}', 'utf8')]
        : [name, data]
    ));
    const zip = await zipFrom(entries, 'fixture-pt-bad.zip');
    await expect(reconstruct(zip)).rejects.toThrow(/校验失败/);
  });
});

describe('pt-archive · 端到端转换 pt → st/l/tt', () => {
  it.each([
    ['st', (n) => n],
    ['l', (n) => n],
    ['tt', (n) => `data/default-user/${n}`],
  ])('pt → %s 产物含重建后的用户数据', async (target, mapPath) => {
    const zip = await zipFrom(ptEntries(), 'fixture-pt.zip');
    const outPath = path.join(await tmpDir(), `out-${target}.zip`);
    await convert(zip, outPath, { target });

    const out = await readZip(outPath);
    expect(out.has(mapPath('characters/Fixture Character.png'))).toBe(true);
    expect(out.has(mapPath('chats/Fixture Character/2026-09-01.jsonl'))).toBe(true);
    expect(out.has(mapPath('worlds/fixture-world.json'))).toBe(true);
    expect(out.has(mapPath('settings.json'))).toBe(true);
    expect(out.has(mapPath('secrets.json'))).toBe(true);
    // 聊天条目数不丢：header + 2 条消息
    const chat = out.get(mapPath('chats/Fixture Character/2026-09-01.jsonl')).toString('utf8');
    expect(chat.split('\n').filter((l) => l.trim()).length).toBe(3);
  });

  it('合成夹具四包判定一致（st/l/tt/pt）', async () => {
    const dir = await tmpDir();
    const outputs = await generateAll(dir);
    expect((await detectLayout(outputs['fixture-pt.zip'])).layout).toBe(LAYOUTS.PT_NATIVE);
  });
});

describe('pt-archive · manifest 顺序无关的完整性校验', () => {
  /** 极简 PT manifest 构造器（schemaVersion 1）。 */
  const manifestFor = (files) => JSON.stringify({
    format: 'pure-tavern-archive',
    schemaVersion: 1,
    modules: [{ moduleId: 'settings' }, { moduleId: 'world-books' }],
    files,
  });

  const recordPath = 'modules/world-books/records/books/w1.json';
  const recordBody = JSON.stringify({ legacyFileId: 'w1', document: { entries: {} } });

  it('manifest.json 位于 ZIP **末尾**时，前序 records 仍然逐条校验 sha256', async () => {
    const { sha256Hex } = await import('../src/core/codec-utils.js');
    const hash = await sha256Hex(new TextEncoder().encode(recordBody));
    // 故意把 manifest 放在 records 之后（合法但少见；旧实现会因此跳过校验）
    const zipPath = await zipFrom([
      [recordPath, new TextEncoder().encode(recordBody)],
      ['manifest.json', new TextEncoder().encode(manifestFor([
        { path: recordPath, moduleId: 'world-books', kind: 'record', sha256: hash },
      ]))],
    ]);
    const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: zipPath, verifyIntegrity: true });
    const names = [];
    for await (const entry of reader.entries()) names.push(entry.fileName);
    expect(names).toContain('worlds/w1.json'); // 校验通过才产出
  });

  it('manifest 在末尾且前序 records 被篡改 → 必须报 hash-mismatch（不得放过）', async () => {
    const { sha256Hex } = await import('../src/core/codec-utils.js');
    const hash = await sha256Hex(new TextEncoder().encode(recordBody));
    const tampered = JSON.stringify({ legacyFileId: 'w1', document: { entries: { evil: true } } });
    const zipPath = await zipFrom([
      [recordPath, new TextEncoder().encode(tampered)],
      ['manifest.json', new TextEncoder().encode(manifestFor([
        { path: recordPath, moduleId: 'world-books', kind: 'record', sha256: hash },
      ]))],
    ]);
    /* 校验发生在第 1 趟（读记录时）或随后的补校验阶段，二者都是**构造 reader 期间**
       —— 所以断言点放在 `createPtNativeHubReader` 本身，而不是遍历生成器。 */
    await expect(
      createPtNativeHubReader({ io: zipIo, sourcePath: zipPath, verifyIntegrity: true }),
    ).rejects.toThrow(/校验失败|hash/i);
  });

  it('manifest.json 位于 ZIP **开头**时行为完全一致（顺序不改变结论）', async () => {
    const { sha256Hex } = await import('../src/core/codec-utils.js');
    const hash = await sha256Hex(new TextEncoder().encode(recordBody));
    const manifest = new TextEncoder().encode(manifestFor([
      { path: recordPath, moduleId: 'world-books', kind: 'record', sha256: hash },
    ]));
    const zipPath = await zipFrom([
      ['manifest.json', manifest],
      [recordPath, new TextEncoder().encode(recordBody)],
    ]);
    const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: zipPath, verifyIntegrity: true });
    const names = [];
    for await (const entry of reader.entries()) names.push(entry.fileName);
    expect(names).toContain('worlds/w1.json');
  });
});

/* ════════════════════════════════════════════════════════════════════════════
 * 2026-12-06 审计 B-1 / B-3 回归：
 *  - 未知 module 的记录/blob 不得静默 skip，必须走 `_pt_private/` 旁路；
 *  - `totalEntries` 不得虚报（producedCount 为真值）；
 *  - 必须有写端（`createPtNativeHubWriter` 的替代：planPtNativeArchive /
 *    writePtNativeArchive），且与 reader 构成无损 round-trip。
 * ════════════════════════════════════════════════════════════════════════════*/

const enc = (s) => new TextEncoder().encode(s);

/**
 * 构造一份**带合法 manifest** 的 PT 归档，并额外塞入任意原始条目。
 *
 * 为什么需要：`createPtNativeHubReader` 要求 manifest 存在（否则抛
 * `missing-manifest`），所以旁路用例不能只塞几条裸记录。这里先用写端生成
 * 合法归档，再在其字节基础上追加「未知模块」条目——这样测的正是真实场景
 * （PT 升级后新增了我们还不认识的 module）。
 */
async function ptArchiveWithExtras(extraEntries, baseEntries = [
  ['settings.json', enc('{"firstRun":false}')],
]) {
  const dir = await tmpDir();
  const basePath = path.join(dir, 'base.zip');
  await writePtNativeArchive({
    io: zipIo,
    entries: baseEntries.map(([p, bytes]) => ({ path: p, bytes })),
    destination: basePath,
  });
  // 读出基础归档的全部条目，再追加 extras，重新打包
  const merged = [];
  const reader = await zipIo.openReader(basePath);
  for await (const entry of reader.entries()) {
    merged.push([entry.fileName, Buffer.from(await entry.read())]);
  }
  await reader.close();
  return zipFrom([...merged, ...extraEntries], 'with-extras.zip');
}

describe('pt-archive · 未知模块旁路保留（B-1：最大静默丢失点）', () => {
  it('未知 module 的 record 与 blob 落 _pt_private/，不再静默丢', async () => {
    const zipPath = await ptArchiveWithExtras([
      ['modules/unknown-mod/records/things/t1.json', enc('{"x":1}')],
      ['modules/unknown-mod/blobs/payloads/p1.bin', new Uint8Array([9, 8, 7])],
    ]);
    const warnings = [];
    const reader = await createPtNativeHubReader({
      io: zipIo, sourcePath: zipPath, onWarning: (m) => warnings.push(m),
    });
    const hub = new Map();
    for await (const entry of reader.entries()) hub.set(entry.fileName, Buffer.from(await entry.read()));

    // 语义重建的那条照常产出
    expect(hub.has('settings.json')).toBe(true);
    // 未知 module 原样保留（字节不丢）
    expect(hub.has(`${PT_PRIVATE_PREFIX}modules/unknown-mod/records/things/t1.json`)).toBe(true);
    expect(hub.has(`${PT_PRIVATE_PREFIX}modules/unknown-mod/blobs/payloads/p1.bin`)).toBe(true);
    expect(Buffer.from(hub.get(`${PT_PRIVATE_PREFIX}modules/unknown-mod/records/things/t1.json`)).toString('utf8'))
      .toBe('{"x":1}');
    // 且必须告警点名（不得静默）
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join('\n')).toContain(PT_PRIVATE_PREFIX);
    expect(reader.passthroughEntries()).toHaveLength(2);
  });

  it('totalEntries 与实际产出同源（不再「进度 100% 但产物更少」）', async () => {
    const zipPath = await ptArchiveWithExtras([], [
      ['settings.json', enc('{"a":1}')],
      ['worlds/w1.json', enc('{"entries":{}}')],
    ]);
    const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: zipPath });
    let produced = 0;
    for await (const entry of reader.entries()) {
      expect(entry.fileName).toBeTruthy();
      produced += 1;
    }
    expect(reader.producedCount()).toBe(produced);
    expect(reader.totalEntries).toBe(produced);
  });

  it('孤儿 messages 旁路保留原始字节，而不是跳过', async () => {
    const zipPath = await ptArchiveWithExtras([
      ['modules/chats/records/messages/orphan.json', enc('[{"mes":"hi"}]')],
    ]);
    const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: zipPath });
    const hub = new Map();
    for await (const entry of reader.entries()) hub.set(entry.fileName, Buffer.from(await entry.read()));
    const key = `${PT_PRIVATE_PREFIX}modules/chats/records/messages/orphan.json`;
    expect(hub.has(key)).toBe(true);
    expect(hub.get(key).toString('utf8')).toBe('[{"mes":"hi"}]');
  });
});

describe('pt-archive · 写端（B-3：补全 createPtNativeHubWriter）', () => {
  it('planPtNativeArchive 把 hub 各映射回对应 module', async () => {
    const plan = planPtNativeArchive([
      { path: 'characters/C.png', bytes: new Uint8Array([137, 80]) },
      { path: 'worlds/w.json', bytes: enc('{"entries":{}}') },
      { path: 'chats/C/2026-09-01.jsonl', bytes: enc('{"character_name":"C"}\n{"mes":"hi"}') },
      { path: 'settings.json', bytes: enc('{"a":1}') },
      { path: 'secrets.json', bytes: enc('{"k":"v"}') },
      { path: 'OpenAI Settings/p1.json', bytes: enc('{"temperature":1}') },
      { path: 'backgrounds/bg.png', bytes: new Uint8Array([1, 2, 3]) },
    ]);
    const modules = Object.keys(plan.counts.byModule).sort();
    expect(modules).toEqual(expect.arrayContaining([
      'characters', 'world-books', 'chats', 'settings', 'secrets', 'presets', 'assets',
    ]));
    for (const file of plan.files) {
      expect(file.path.startsWith('modules/')).toBe(true);
      expect(['record', 'blob']).toContain(file.kind);
    }
  });

  it('不可逆条目原样保留到 passthrough 模块，不静默丢', async () => {
    const plan = planPtNativeArchive([
      { path: '_compat/tt/user/lan-sync/a.json', bytes: enc('{}') },
      { path: `${PT_PRIVATE_PREFIX}modules/x/records/y/z.json`, bytes: enc('{}') },
      { path: '_tauritavern/mcp/servers.json', bytes: enc('{}') },
      { path: 'group chats/g1.jsonl', bytes: enc('{}') },
    ]);
    expect(plan.counts.byModule.passthrough).toBe(4);
    expect(plan.skipped).toHaveLength(4);
    for (const item of plan.skipped) expect(item.reason).toContain('原样保留');
  });

  it('派生缓存（thumbnails/vectors/backups）如实跳过并给原因', async () => {
    const plan = planPtNativeArchive([
      { path: 'thumbnails/t.png', bytes: enc('t') },
      { path: 'vectors/v.json', bytes: enc('{}') },
      { path: 'backups/b.json', bytes: enc('{}') },
    ]);
    expect(plan.files).toEqual([]);
    expect(plan.skipped).toHaveLength(3);
    for (const item of plan.skipped) expect(item.reason).toContain('自动重建');
  });

  it('manifest 逐条目真实 sha256 / size（不得虚报）', async () => {
    const entries = [
      { path: 'worlds/w.json', bytes: enc('{"entries":{}}') },
      { path: 'settings.json', bytes: enc('{"a":1}') },
    ];
    const outPath = path.join(await tmpDir(), 'writer-manifest.zip');
    const warnings = [];
    const res = await writePtNativeArchive({
      io: zipIo, entries, destination: outPath, onWarning: (m) => warnings.push(m),
    });
    const { sha256Hex } = await import('../src/core/codec-utils.js');
    for (const desc of res.manifest.files) {
      expect(desc.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(desc.size).toBeGreaterThan(0);
    }
    /* 写端不是「原字节直存」：它把 hub 文件重建成 PT 记录（4 空格 JSON + 尾随换行），
       所以哈希应当等于**重建后记录体**的哈希，而不是原始 hub 字节。
       这里用 plan 里的真实字节验证「manifest 的 sha256 确实来自实际写出的字节」。 */
    const worldFile = res.plan.files.find((f) => f.moduleId === 'world-books');
    const expected = await sha256Hex(worldFile.bytes);
    const worldDesc = res.manifest.files.find((f) => f.moduleId === 'world-books');
    expect(worldDesc.sha256).toBe(expected);
    // 且记录体确实是包裹后的结构（证明重建生效，不是原样搬运）
    const rebuilt = JSON.parse(Buffer.from(worldFile.bytes).toString('utf8'));
    expect(rebuilt).toMatchObject({ legacyFileId: 'w', name: 'w', document: { entries: {} } });
    // manifest 目录统计与文件数一致
    const totalFromModules = res.manifest.modules.reduce((sum, m) => sum + m.recordCount + m.blobCount, 0);
    expect(totalFromModules).toBe(res.manifest.files.length);
    expect(res.written).toBe(res.manifest.files.length + 1); // +manifest.json
    expect(warnings).toEqual([]);
  });

  it('写端 → reader 无损 round-trip（B-3 结构性缺口闭环）', async () => {
    const entries = [
      { path: 'characters/C.png', bytes: new Uint8Array([137, 80, 78, 71]) },
      { path: 'worlds/w.json', bytes: enc('{"entries":{"0":{"content":"lore"}}}') },
      { path: 'chats/C/2026-09-01.jsonl', bytes: enc('{"character_name":"C"}\n{"mes":"hi"}') },
      { path: 'settings.json', bytes: enc('{"firstRun":false}') },
      { path: 'secrets.json', bytes: enc('{"k":"v"}') },
      { path: 'OpenAI Settings/p1.json', bytes: enc('{"temperature":1}') },
      { path: 'backgrounds/bg.png', bytes: new Uint8Array([1, 2, 3]) },
    ];
    const outPath = path.join(await tmpDir(), 'writer-roundtrip.zip');
    await writePtNativeArchive({ io: zipIo, entries, destination: outPath });

    // 产物必须是合法 PT 原生归档
    expect((await detectLayout(outPath)).layout).toBe(LAYOUTS.PT_NATIVE);

    const reader = await createPtNativeHubReader({ io: zipIo, sourcePath: outPath });
    const hub = new Map();
    for await (const entry of reader.entries()) hub.set(entry.fileName, Buffer.from(await entry.read()));

    expect([...hub.keys()].sort()).toEqual([
      'OpenAI Settings/p1.json',
      'backgrounds/bg.png',
      'characters/C.png',
      'chats/C/2026-09-01.jsonl',
      'secrets.json',
      'settings.json',
      'worlds/w.json',
    ].sort());
    expect(JSON.parse(hub.get('worlds/w.json').toString('utf8')).entries['0'].content).toBe('lore');
    expect(JSON.parse(hub.get('settings.json').toString('utf8')).firstRun).toBe(false);
    expect(reader.producedCount()).toBe(reader.totalEntries);
  });

  it('写端缺少 io 时明确抛错，不静默失败', async () => {
    await expect(writePtNativeArchive({ entries: [] })).rejects.toThrow(/io/);
  });

  it('包内含非 PT 格式的 manifest.json 时按 missing-manifest 报错而不是 TypeError 崩溃', async () => {
    const outPath = path.join(await tmpDir(), 'non-pt-manifest.zip');
    const writer = await zipIo.createWriter(outPath);
    await writer.add('manifest.json', enc('{"name":"unrelated-extension","version":"1.0.0"}'));
    await writer.close();
    await expect(
      createPtNativeHubReader({ io: zipIo, sourcePath: outPath }),
    ).rejects.toMatchObject({ name: 'PtArchiveError', code: 'missing-manifest' });
  });
});
