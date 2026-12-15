import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { zipIo } from '../src/core/zip-io.js';
import { detectFromReader, detectLayout, LAYOUTS } from '../src/core/detect.js';
import { inspectPackage, INSPECT_VERDICTS, CATEGORIES } from '../src/core/inspect.js';
import { generatePlan } from '../src/core/plan-preview.js';
import { convert, TARGETS, routeSource, extensionScopeOf } from '../src/core/transform.js';
import { copyBackRecord } from '../src/core/zone-model.js';
import { generateDeltaArchive } from '../src/core/delta.js';

async function makeZipFile(entries, name = 'archive.zip') {
  const writer = await zipIo.createWriter();
  for (const [entryName, data] of entries) {
    await writer.add(entryName, typeof data === 'string' ? new TextEncoder().encode(data) : data);
  }
  const dest = await writer.close();
  const blob = await dest.getData();
  return new File([blob], name, { type: 'application/zip' });
}

async function readZipEntries(zipSource) {
  const reader = await zipIo.openReader(zipSource);
  const map = new Map();
  try {
    for await (const entry of reader.entries()) {
      map.set(entry.fileName, Buffer.from(await entry.read()));
    }
  } finally {
    await reader.close();
  }
  return map;
}

describe('TT 识别绝对禁止文件名启发 & 全形态结构识别', () => {
  it('文件名暗示宿主但内容为无关结构时一律返回 UNKNOWN（零文件名启发）', async () => {
    for (const filename of [
      'tt_fake.zip',
      'tauritavern_backup.zip',
      'luker_fake.zip',
      'Luker-export.zip',
      'st_fake.zip',
      'sillytavern_export.zip',
      'pt_fake.zip',
    ]) {
      const file = await makeZipFile([['random/hello.txt', 'plain text']], filename);
      const det = await detectLayout(file);
      expect(det.layout, `filename=${filename}`).toBe(LAYOUTS.UNKNOWN);
    }
  });

  it('带误导性文件名或随机名的标准 TT 包稳定识别为 TT', async () => {
    for (const filename of ['luker_actually_tt.zip', 'my-backup-123.zip', 'backup.dat.zip']) {
      const file = await makeZipFile([
        ['data/default-user/characters/Alice.png', 'png'],
        ['data/default-user/settings.json', '{}'],
      ], filename);
      const det = await detectLayout(file);
      expect(det.layout).toBe(LAYOUTS.TT);
      expect(det.handle).toBe('default-user');
    }
  });

  it('仅含全局扩展（data/extensions/third-party）或 TT 私有子集也识别为 TT', async () => {
    const extOnly = await makeZipFile([
      ['data/extensions/third-party/my-ext/manifest.json', '{"display_name":"My Ext"}'],
      ['data/extensions/third-party/my-ext/index.js', 'console.log(1);'],
    ], 'random-ext.zip');
    expect((await detectLayout(extOnly)).layout).toBe(LAYOUTS.TT);

    const sourceOnly = await makeZipFile([
      ['data/_tauritavern/extension-sources/global/my-ext.json', '{"remote_url":"https://github.com/a/b"}'],
    ], 'random-sources.zip');
    expect((await detectLayout(sourceOnly)).layout).toBe(LAYOUTS.TT);

    const cacheOnly = await makeZipFile([
      ['data/_css/custom.css', 'body{}'],
      ['data/_cache/derived.bin', '123'],
    ], 'random-cache.zip');
    expect((await detectLayout(cacheOnly)).layout).toBe(LAYOUTS.TT);
  });

  it('TT 包带非 pure-tavern-archive 的 manifest.format 或 schemaVersion 时仍识别为 TT', async () => {
    const withFormat = await makeZipFile([
      ['manifest.json', JSON.stringify({ format: 'tauritavern-export', version: 2 })],
      ['data/default-user/characters/Bob.png', 'png'],
    ], 'tt-with-manifest.zip');
    expect((await detectLayout(withFormat)).layout).toBe(LAYOUTS.TT);

    const withArbitraryFormatAndData = await makeZipFile([
      ['manifest.json', JSON.stringify({ format: 'custom-v1', schemaVersion: 1 })],
      ['data/default-user/settings.json', '{"a":1}'],
    ], 'tt-with-schema.zip');
    expect((await detectLayout(withArbitraryFormatAndData)).layout).toBe(LAYOUTS.TT);

    const ptNative = await makeZipFile([
      ['manifest.json', JSON.stringify({ format: 'pure-tavern-archive', handle: 'default-user' })],
      ['modules/core/records/characters/1.json', '{}'],
    ], 'pt-native.zip');
    expect((await detectLayout(ptNative)).layout).toBe(LAYOUTS.PT_NATIVE);
  });

  it('Windows 反斜杠与 ./ 前缀路径下 TT 识别、分类、计划与转换全通', async () => {
    const entries = [
      ['.\\data\\default-user\\characters\\Win.png', 'png-win'],
      ['./data/default-user/settings.json', '{"w":1}'],
      ['data\\extensions\\third-party\\win-ext\\manifest.json', '{"display_name":"Win"}'],
    ];
    const file = await makeZipFile(entries, 'win-paths.zip');
    const det = await detectLayout(file);
    expect(det.layout).toBe(LAYOUTS.TT);

    const plan = await generatePlan(file, 'st');
    expect(plan.sourceLayout).toBe(LAYOUTS.TT);
    expect(plan.categories[CATEGORIES.CHARACTERS].count).toBe(1);
    expect(plan.categories[CATEGORIES.GLOBAL_EXTENSIONS].count).toBe(1);

    const inspectReport = await inspectPackage(file, { generatePlan });
    expect(inspectReport.layout.detected).toBe(LAYOUTS.TT);
    expect(inspectReport.verdict.code).toBe(INSPECT_VERDICTS.OK);
  });

  it('自定义 TT 用户 handle（data/Alice/）识别、扩展去重、体检与转换不丢数据', async () => {
    const entries = [
      ['data/Alice/characters/Aria.png', 'aria-bytes'],
      ['data/Alice/settings.json', '{"alice":true}'],
      ['data/Alice/extensions/local-ext/manifest.json', '{"display_name":"Local"}'],
      ['data/Alice/extensions/local-ext/index.js', '// local'],
      ['data/extensions/third-party/local-ext/manifest.json', '{"display_name":"Global"}'],
    ];
    const file = await makeZipFile(entries, 'alice-tt.zip');
    const det = await detectLayout(file);
    expect(det.layout).toBe(LAYOUTS.TT);
    expect(det.handle).toBe('Alice');

    expect(extensionScopeOf('data/Alice/extensions/local-ext/index.js', LAYOUTS.TT))
      .toEqual({ name: 'local-ext', scope: 'user' });
    expect(routeSource('data/Alice/characters/Aria.png', LAYOUTS.TT))
      .toEqual({ kind: 'user', hubPath: 'characters/Aria.png' });

    const dir = await mkdtemp(path.join(os.tmpdir(), 'tt-handle-'));
    const outZip = path.join(dir, 'out-st.zip');
    await convert(file, outZip, { target: TARGETS.ST, io: zipIo });
    const outEntries = await readZipEntries(outZip);
    expect(outEntries.has('characters/Aria.png')).toBe(true);
    expect(outEntries.get('extensions/local-ext/index.js').toString('utf8')).toBe('// local');
  });

  it('单层外包装文件夹（如导出文件夹打包）自动剥离并识别转换成功', async () => {
    const entries = [
      ['MyBackupFolder/data/default-user/characters/Wrapped.png', 'wrapped-bytes'],
      ['MyBackupFolder/data/default-user/settings.json', '{"ok":true}'],
    ];
    const file = await makeZipFile(entries, 'wrapped.zip');
    const det = await detectLayout(file);
    expect(det.layout).toBe(LAYOUTS.TT);
    expect(det.rootPrefix).toBe('MyBackupFolder/');

    const plan = await generatePlan(file, 'st');
    expect(plan.sourceLayout).toBe(LAYOUTS.TT);
    expect(plan.categories[CATEGORIES.CHARACTERS].count).toBe(1);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'tt-wrap-'));
    const outZip = path.join(dir, 'out-st.zip');
    await convert(file, outZip, { target: TARGETS.ST, io: zipIo });
    const outEntries = await readZipEntries(outZip);
    expect(outEntries.has('characters/Wrapped.png')).toBe(true);
    expect(outEntries.has('MyBackupFolder/data/default-user/characters/Wrapped.png')).toBe(false);
  });
});

describe('本次全面排查修复的回归校验', () => {
  it('copyBackRecord 在无 declaredLayout 时按 host 兜底保留布局', () => {
    expect(copyBackRecord({ id: 'p1', name: 'a.zip', host: 'tt', declaredLayout: '' }).layout).toBe('tt');
    expect(copyBackRecord({ id: 'p2', name: 'b.zip', host: 'luker', declaredLayout: '' }).layout).toBe('l');
    expect(copyBackRecord({ id: 'p3', name: 'c.zip', host: 'unknown', declaredLayout: '' }).layout).toBeUndefined();
  });

  it('generateDeltaArchive 传入 target 后写入非空 _delta_manifest.json.target', async () => {
    const base = await makeZipFile([['data/default-user/settings.json', '{"v":1}']], 'base.zip');
    const target = await makeZipFile([
      ['data/default-user/settings.json', '{"v":2}'],
      ['data/default-user/characters/New.png', 'png'],
    ], 'target.zip');
    const { deltaBlob } = await generateDeltaArchive(base, target, {
      baseName: 'base.zip',
      target: 'tt',
    });
    const entries = await readZipEntries(deltaBlob);
    const manifest = JSON.parse(entries.get('_delta_manifest.json').toString('utf8'));
    expect(manifest.target).toBe('tt');
  });

  it('index.js 已移除全部文件名启发且修正了自动更新与未知包自愈接线', async () => {
    const indexSrc = await readFile(path.resolve('index.js'), 'utf8');
    expect(indexSrc).not.toContain('inferLayoutFromName');
    expect(indexSrc).toContain('updateFileLayout');
    expect(indexSrc).toContain("commit?.commit?.sha");
    expect(indexSrc).toContain('applyUpdate: async (ctx)');
    expect(indexSrc).toContain("'pt-native': 'pt'");
  });
});
