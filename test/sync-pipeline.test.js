import { describe, expect, it, vi } from 'vitest';
import {
  PIPELINE_STAGES,
  PIPELINE_STATUS,
  PUSH_STRATEGIES,
  MERGE_MODES,
  deepMergePlainObject,
  resolveHostPushStrategy,
  normalizePipelineStages,
  mergeArchivesUnified,
  createSyncPipeline,
} from '../src/core/sync-pipeline.js';
import { findStEntityOnlyExtensions, EXT_PACK_MODES } from '../src/core/extension-pack-mode.js';
import { zipIo } from '../src/core/zip-io.js';
import { encodeJson, decodeUtf8 } from '../src/core/codec-utils.js';
import { DELTA_MANIFEST_ENTRY } from '../src/core/backup-set.js';
import { executeStItemRestore } from '../src/ui/st-item-restore.js';
import { buildStRestorePlan } from '../src/core/st-restore-plan.js';

async function makeZip(entries) {
  const writer = await zipIo.createWriter();
  for (const [path, value] of Object.entries(entries)) {
    const bytes = value instanceof Uint8Array
      ? value
      : (typeof value === 'string' ? new TextEncoder().encode(value) : encodeJson(value));
    await writer.add(path, bytes);
  }
  const dest = await writer.close();
  return dest && typeof dest.getData === 'function' ? await dest.getData() : dest;
}

async function readZipEntries(blob) {
  const reader = await zipIo.openReader(blob);
  const out = {};
  for await (const entry of reader.entries()) {
    const raw = await entry.read();
    out[entry.fileName] = decodeUtf8(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
  }
  await reader.close();
  return out;
}

describe('sync-pipeline core', () => {
  it('resolves host push strategies strictly from host capabilities', () => {
    expect(resolveHostPushStrategy('luker')).toBe(PUSH_STRATEGIES.BULK);
    expect(resolveHostPushStrategy('st')).toBe(PUSH_STRATEGIES.ITEM);
    expect(resolveHostPushStrategy('tt')).toBe(PUSH_STRATEGIES.MANUAL);
    expect(resolveHostPushStrategy('pt')).toBe(PUSH_STRATEGIES.MANUAL);
  });

  it('normalizes composable pipeline stages in canonical order', () => {
    expect(normalizePipelineStages(['push', 'pull', 'merge'])).toEqual([
      PIPELINE_STAGES.PULL,
      PIPELINE_STAGES.MERGE,
      PIPELINE_STAGES.PUSH,
    ]);
    expect(normalizePipelineStages(['merge', 'pull'])).toEqual([
      PIPELINE_STAGES.PULL,
      PIPELINE_STAGES.MERGE,
    ]);
  });

  it('deep-merges plain objects while replacing arrays wholesale', () => {
    const merged = deepMergePlainObject(
      { a: 1, nested: { keep: true, old: 'x' }, list: [1, 2] },
      { b: 2, nested: { old: 'y', added: 3 }, list: [9] },
    );
    expect(merged).toEqual({
      a: 1,
      b: 2,
      nested: { keep: true, old: 'y', added: 3 },
      list: [9],
    });
  });

  it('mergeArchivesUnified applies delta added/modified/deleted, strips manifest, and deep-merges settings.json', async () => {
    const baseBlob = await makeZip({
      'characters/alice.json': { name: 'Alice', version: 1 },
      'characters/deleted.json': { name: 'Gone' },
      'settings.json': { theme: 'dark', keepMe: true, tags: ['a', 'b'] },
    });
    const deltaBlob = await makeZip({
      [DELTA_MANIFEST_ENTRY]: {
        schemaVersion: 1,
        changes: {
          added: ['characters/bob.json'],
          modified: ['characters/alice.json', 'settings.json'],
          deleted: ['characters/deleted.json'],
        },
      },
      'characters/alice.json': { name: 'Alice', version: 2 },
      'characters/bob.json': { name: 'Bob' },
      'settings.json': { theme: 'light', tags: ['c'] },
    });

    const res = await mergeArchivesUnified(baseBlob, deltaBlob);
    expect(res.mode).toBe(MERGE_MODES.DELTA);
    expect(res.deletedCount).toBe(1);
    const out = await readZipEntries(res.resultBlob);
    expect(out[DELTA_MANIFEST_ENTRY]).toBeUndefined();
    expect(out['characters/deleted.json']).toBeUndefined();
    expect(JSON.parse(out['characters/alice.json'])).toEqual({ name: 'Alice', version: 2 });
    expect(JSON.parse(out['characters/bob.json'])).toEqual({ name: 'Bob' });
    expect(JSON.parse(out['settings.json'])).toEqual({ theme: 'light', keepMe: true, tags: ['c'] });
  });

  it('mergeArchivesUnified supports overlay merge mode without delta manifest', async () => {
    const baseBlob = await makeZip({
      'characters/a.json': { name: 'A' },
      'settings.json': { lang: 'zh', keep: 1 },
    });
    const overlayBlob = await makeZip({
      'characters/b.json': { name: 'B' },
      'settings.json': { lang: 'en' },
    });
    const res = await mergeArchivesUnified(baseBlob, overlayBlob);
    expect(res.mode).toBe(MERGE_MODES.OVERLAY);
    const out = await readZipEntries(res.resultBlob);
    expect(JSON.parse(out['characters/a.json'])).toEqual({ name: 'A' });
    expect(JSON.parse(out['characters/b.json'])).toEqual({ name: 'B' });
    expect(JSON.parse(out['settings.json'])).toEqual({ lang: 'en', keep: 1 });
  });

  it('createSyncPipeline supports pull+merge pause then resume push for Luker and manual handoff for TT/PT', async () => {
    const baseBlob = await makeZip({ 'characters/a.json': { name: 'A' } });
    const incomingBlob = await makeZip({ 'characters/b.json': { name: 'B' } });

    const pushBulk = vi.fn(async () => ({ ok: true }));
    const p1 = createSyncPipeline({
      hostPlatform: 'luker',
      stages: ['pull', 'merge', 'push'],
      pauseAfterStage: 'merge',
      incomingBlob,
      adapters: {
        pull: async () => ({ blob: baseBlob, name: 'base.zip' }),
        pushBulk,
      },
    });
    const paused = await p1.start();
    expect(paused.status).toBe(PIPELINE_STATUS.PAUSED);
    expect(paused.completedStages).toEqual(['pull', 'merge']);
    expect(pushBulk).not.toHaveBeenCalled();

    const resumed = await p1.resume();
    expect(resumed.status).toBe(PIPELINE_STATUS.DONE);
    expect(pushBulk).toHaveBeenCalledTimes(1);

    const pManual = createSyncPipeline({
      hostPlatform: 'tt',
      stages: ['pull', 'merge', 'push'],
      incomingBlob,
      adapters: {
        pull: async () => ({ blob: baseBlob, name: 'base.zip' }),
      },
    });
    const manualOut = await pManual.start();
    expect(manualOut.status).toBe(PIPELINE_STATUS.AWAITING_MANUAL);
    expect(manualOut.pushStrategy).toBe(PUSH_STRATEGIES.MANUAL);
  });

  it('findStEntityOnlyExtensions flags full-only extensions when target is ST', () => {
    const nodes = [
      {
        id: 'group:extensions',
        children: [
          { id: 'ext:alpha', path: 'ext:alpha', leaf: true },
          { id: 'ext:beta', path: 'ext:beta', leaf: true },
        ],
      },
    ];
    const modeOf = (name) => (name === 'alpha' ? EXT_PACK_MODES.FULL : EXT_PACK_MODES.BOTH);
    expect(findStEntityOnlyExtensions(nodes, modeOf, 'st')).toEqual(['alpha']);
    expect(findStEntityOnlyExtensions(nodes, modeOf, 'luker')).toEqual([]);
  });

  it('executeStItemRestore skips already completedPaths on resume and reports resumed vs uploaded items', async () => {
    const files = {
      'worlds/w1.json': JSON.stringify({ entries: { 0: { uid: 0 } } }),
      'worlds/w2.json': JSON.stringify({ entries: { 0: { uid: 0 } } }),
    };
    const plan = buildStRestorePlan([{ path: 'worlds/w1.json' }, { path: 'worlds/w2.json' }]);
    const completed = new Set(['worlds/w1.json']);
    const onItemDone = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '{}',
      json: async () => ({}),
    }));
    const rep = await executeStItemRestore(plan, {
      fetchFn: fetchMock,
      csrfToken: 'tok',
      readEntry: async (path) => files[path],
      completedPaths: completed,
      onItemDone,
    });
    expect(rep.failed).toEqual([]);
    expect(rep.counts.restored).toBe(2);
    expect(rep.restored.find((r) => r.path === 'worlds/w1.json')?.resumed).toBe(true);
    expect(rep.restored.find((r) => r.path === 'worlds/w2.json')?.resumed).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onItemDone).toHaveBeenCalledTimes(2);
  });
});
