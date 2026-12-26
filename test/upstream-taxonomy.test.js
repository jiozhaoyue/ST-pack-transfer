import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CATEGORIES, UPSTREAM_TAXONOMY, categoryOfHubPath } from '../src/core/categories.js';
import {
  CHART_GROUPS,
  isPrivateConfigPath,
  groupKeyOf,
  deriveCategorySelection,
} from '../src/core/chart-model.js';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('upstream declarative taxonomy & non-conflation invariants', () => {
  it('classifies secrets.json as independent API secrets (NEVER host private config)', () => {
    expect(categoryOfHubPath('secrets.json')).toBe(CATEGORIES.SECRETS);
    expect(isPrivateConfigPath('secrets.json')).toBe(false);
    expect(groupKeyOf({ category: CATEGORIES.SECRETS, hubPath: 'secrets.json' })).toBe('secrets');
    expect(CHART_GROUPS.some((g) => g.key === 'secrets')).toBe(true);
  });

  it('separates settings.json from presets and chats cleanly', () => {
    expect(categoryOfHubPath('settings.json')).toBe(CATEGORIES.SETTINGS);
    expect(groupKeyOf({ category: CATEGORIES.SETTINGS, hubPath: 'settings.json' })).toBe('settings');

    for (const presetPath of [
      'OpenAI Settings/default.json',
      'NovelAI Settings/default.json',
      'KoboldAI Settings/default.json',
      'TextGen Settings/default.json',
      'instruct/chatml.json',
      'context/default.json',
      'sysprompt/default.json',
      'reasoning/default.json',
      'themes/dark.json',
      'QuickReplies/main.json',
    ]) {
      expect(categoryOfHubPath(presetPath)).toBe(CATEGORIES.PRESETS);
      expect(groupKeyOf({ category: CATEGORIES.PRESETS, hubPath: presetPath })).toBe('presets');
    }

    for (const chatPath of ['chats/Alice/1.jsonl', 'group chats/g1.jsonl', 'groups/g1.json']) {
      expect(categoryOfHubPath(chatPath)).toBe(CATEGORIES.CHATS);
      expect(groupKeyOf({ category: CATEGORIES.CHATS, hubPath: chatPath })).toBe('chats');
    }
  });

  it('deriveCategorySelection toggles settings, presets, secrets, chats independently', () => {
    const nodes = [
      { id: 'group:presets', children: [{ id: 'p1', leaf: true }] },
      { id: 'group:settings', children: [{ id: 's1', leaf: true }] },
      { id: 'group:secrets', children: [{ id: 'k1', leaf: true }] },
      { id: 'group:chats', children: [{ id: 'c1', leaf: true }] },
      { id: 'group:lorebooks', children: [{ id: 'w1', leaf: true }] },
    ];
    const onlySettings = deriveCategorySelection({ nodes, isChecked: (n) => n.id === 's1' });
    expect(onlySettings).toEqual({
      settings: true,
      presets: false,
      secrets: false,
      lorebooks: false,
      chats: false,
    });
    const onlySecrets = deriveCategorySelection({ nodes, isChecked: (n) => n.id === 'k1' });
    expect(onlySecrets).toEqual({
      settings: false,
      presets: false,
      secrets: true,
      lorebooks: false,
      chats: false,
    });
  });

  it('every directory in upstream-taxonomy.json maps cleanly to a non-null category and non-unknown chart group', () => {
    const tax = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/upstream-taxonomy.json'), 'utf8'));
    expect(UPSTREAM_TAXONOMY.dirPrefixes.length).toBeGreaterThanOrEqual(Object.keys(tax.upstreamDirectories).length);
    for (const [dir, expectedCat] of Object.entries(tax.upstreamDirectories)) {
      const sample = `${dir}/sample.json`;
      const cat = categoryOfHubPath(sample);
      expect(cat, `upstream dir ${dir}`).toBe(expectedCat);
      expect(groupKeyOf({ category: cat, hubPath: sample })).not.toBe('unknown');
    }
  });
});
