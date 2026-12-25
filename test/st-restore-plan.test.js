import { describe, expect, it } from 'vitest';
import {
  HOST_MATRIX,
  RESTORE_GRANULARITY,
  BACKUP_SELECTION,
  getHostCapabilities,
  canBulkRestore,
  canItemRestore,
  capabilityState,
  HOST_CAPABILITIES,
  KB_FIELD_ALIASES,
  toKbHostEntry,
} from '../src/core/host-capabilities.js';
import {
  buildStRestorePlan,
  isSafeRestorePath,
  describeStRestoreCapability,
  ST_ENDPOINTS,
  ST_OP_KINDS,
  ST_RESTORE_CATEGORIES,
  ST_SKIP_REASONS,
  ST_DATA_KINDS,
} from '../src/core/st-restore-plan.js';

const KNOWN_HOSTS = ['st', 'luker', 'tt', 'pt'];
const CONTRACT_FIELDS = [
  'bulkRestore', 'itemRestore', 'granularity', 'backupSelection',
  'accountWindow', 'storagePage', 'serverTransfer', 'userFiles',
  'storageEngines', 'nativeExportTrigger', 'nativeBusyProbe', 'excluded',
];

describe('HOST_MATRIX · 契约完整性', () => {
  it('四宿主齐全且冻结', () => {
    for (const host of KNOWN_HOSTS) {
      expect(HOST_MATRIX[host]).toBeTruthy();
      expect(Object.isFrozen(HOST_MATRIX[host])).toBe(true);
    }
    expect(Object.isFrozen(HOST_MATRIX)).toBe(true);
  });

  it('getHostCapabilities 返回 §1.2 全部字段', () => {
    for (const host of KNOWN_HOSTS) {
      const cap = getHostCapabilities(host);
      expect(cap.known).toBe(true);
      for (const field of CONTRACT_FIELDS) {
        expect(cap).toHaveProperty(field);
      }
      expect(Array.isArray(cap.userFiles)).toBe(true);
      expect(Array.isArray(cap.excluded)).toBe(true);
      expect(Array.isArray(cap.storageEngines)).toBe(true);
      expect(Object.values(RESTORE_GRANULARITY)).toContain(cap.granularity);
      expect(Object.values(BACKUP_SELECTION)).toContain(cap.backupSelection);
    }
  });

  it('粒度与端点能力自洽：granularity=none ⇔ 无任何写入端点', () => {
    for (const host of KNOWN_HOSTS) {
      const cap = getHostCapabilities(host);
      if (cap.granularity === RESTORE_GRANULARITY.NONE) {
        expect(cap.bulkRestore).toBe(false);
        expect(cap.itemRestore).toBe(false);
      } else {
        expect(cap.bulkRestore || cap.itemRestore).toBe(true);
      }
    }
  });
});

describe('HOST_MATRIX · ST 分项回灌事实', () => {
  const st = getHostCapabilities('st');

  it('ST 无整包恢复、有分项回灌（D-22 三态分级核心）', () => {
    expect(st.bulkRestore).toBe(false);
    expect(st.itemRestore).toBe(true);
    expect(st.granularity).toBe(RESTORE_GRANULARITY.CATEGORY);
    expect(canBulkRestore('st')).toBe(false);
    expect(canItemRestore('st')).toBe(true);
  });

  it('ST 可写类目覆盖核心数据，且不含派生缓存', () => {
    for (const prefix of [
      'characters/', 'chats/', 'group chats/', 'groups/', 'worlds/',
      'themes/', 'movingUI/', 'QuickReplies/', 'backgrounds/', 'User Avatars/',
      'settings.json', 'secrets.json',
    ]) {
      expect(st.userFiles).toContain(prefix);
    }
    for (const prefix of ['thumbnails/', 'vectors/', 'assets/', 'backups/']) {
      expect(st.userFiles).not.toContain(prefix);
    }
  });

  it('ST 明确不可恢复项必须在 excluded 申报，不得只留在文档', () => {
    for (const prefix of ['assets/', 'thumbnails/', 'vectors/', 'extensions/']) {
      expect(st.excluded).toContain(prefix);
    }
  });

  it('ST 备份不支持透传选择', () => {
    expect(st.backupSelection).toBe(BACKUP_SELECTION.FULL_ONLY);
  });
});

describe('HOST_MATRIX · 其它宿主事实', () => {
  it('Luker 整包恢复 + 文件级粒度 + 透传选择', () => {
    const cap = getHostCapabilities('luker');
    expect(cap.bulkRestore).toBe(true);
    expect(cap.granularity).toBe(RESTORE_GRANULARITY.FILE);
    expect(cap.backupSelection).toBe(BACKUP_SELECTION.SELECTIVE);
  });

  it('TT / PT 无任何编程写入端点', () => {
    for (const host of ['tt', 'pt']) {
      const cap = getHostCapabilities(host);
      expect(cap.bulkRestore).toBe(false);
      expect(cap.itemRestore).toBe(false);
      expect(cap.granularity).toBe(RESTORE_GRANULARITY.NONE);
      expect(cap.excluded).toContain('*');
    }
  });

  it('serverTransfer 恒 false', () => {
    for (const host of KNOWN_HOSTS) {
      expect(getHostCapabilities(host).serverTransfer).toBe(false);
    }
  });
});

describe('getHostCapabilities · 归一与 fail-closed', () => {
  it("'l' 与 'luker' 等价", () => {
    expect(getHostCapabilities('l')).toEqual(getHostCapabilities('luker'));
  });

  it('大小写 / 首尾空白不敏感', () => {
    expect(getHostCapabilities(' ST ')).toEqual(getHostCapabilities('st'));
    expect(getHostCapabilities('Luker')).toEqual(getHostCapabilities('luker'));
  });

  it('未知平台一律保守默认（绝不猜能力）', () => {
    for (const platform of ['standalone', '', 'unknown', 'foo', undefined, null]) {
      const cap = getHostCapabilities(platform);
      expect(cap.known).toBe(false);
      expect(cap.bulkRestore).toBe(false);
      expect(cap.itemRestore).toBe(false);
      expect(cap.granularity).toBe(RESTORE_GRANULARITY.NONE);
      expect(cap.userFiles).toEqual([]);
      expect(cap.excluded).toEqual([]);
    }
  });

  it('原型链键不得被当成宿主', () => {
    for (const platform of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const cap = getHostCapabilities(platform);
      expect(cap.known).toBe(false);
      expect(cap.bulkRestore).toBe(false);
    }
  });
});

describe('历史 HOST_CAPABILITIES 向后兼容', () => {
  it('四项探测声明与 HOST_MATRIX 同值（单一真源派生）', () => {
    for (const kind of ['accountWindow', 'storagePage', 'serverTransfer']) {
      for (const host of KNOWN_HOSTS) {
        expect(HOST_CAPABILITIES[kind][host]).toBe(HOST_MATRIX[host][kind]);
      }
    }
    expect(HOST_CAPABILITIES.assetList).toEqual({ st: true, luker: true, pl: true, pt: false });
  });

  it('capabilityState 三态语义不变', () => {
    expect(capabilityState('assetList', 'st')).toEqual({ supported: true, known: true });
    expect(capabilityState('assetList', 'tt')).toEqual({ supported: false, known: false });
    expect(capabilityState('accountWindow', 'standalone')).toEqual({ supported: false, known: true });
    expect(capabilityState('nope', 'st')).toEqual({ supported: false, known: false });
  });
});

/* ───────────────────────── buildStRestorePlan ───────────────────────── */

const entry = (path, bytes = new Uint8Array([1, 2, 3])) => ({ path, bytes });

describe('buildStRestorePlan · 类目映射', () => {
  it('角色卡 / 聊天 / 世界书 / 预设 / 主题 / 快捷回复 / 背景 / 头像 全部生成 op', () => {
    const plan = buildStRestorePlan([
      entry('characters/Fixture.png'),
      entry('chats/Fixture/2026-09-01.jsonl'),
      entry('group chats/g1.jsonl'),
      entry('groups/g1.json'),
      entry('worlds/w1.json'),
      entry('OpenAI Settings/p1.json'),
      entry('themes/dark.json'),
      entry('movingUI/layout.json'),
      entry('QuickReplies/qr.json'),
      entry('backgrounds/bg.png'),
      entry('User Avatars/me.png'),
      entry('user/images/x.png'),
      entry('settings.json'),
      entry('secrets.json'),
    ], { layout: 'st', includeSecrets: true });

    expect(plan.skipped).toEqual([]);
    const byCat = Object.fromEntries(plan.ops.map((op) => [op.category, op]));
    expect(byCat[ST_RESTORE_CATEGORIES.CHARACTERS].endpoint).toBe(ST_ENDPOINTS.charactersImport);
    expect(byCat[ST_RESTORE_CATEGORIES.CHATS].endpoint).toBe(ST_ENDPOINTS.chatsSave);
    expect(byCat[ST_RESTORE_CATEGORIES.GROUP_CHATS].endpoint).toBe(ST_ENDPOINTS.groupChatSave);
    expect(byCat[ST_RESTORE_CATEGORIES.GROUPS].endpoint).toBe(ST_ENDPOINTS.groupsEdit);
    expect(byCat[ST_RESTORE_CATEGORIES.LOREBOOKS].endpoint).toBe(ST_ENDPOINTS.worldinfoEdit);
    expect(byCat[ST_RESTORE_CATEGORIES.PRESETS].endpoint).toBe(ST_ENDPOINTS.presetsSave);
    expect(byCat[ST_RESTORE_CATEGORIES.PRESETS].meta.apiId).toBe('openai');
    expect(byCat[ST_RESTORE_CATEGORIES.THEMES].endpoint).toBe(ST_ENDPOINTS.themesSave);
    expect(byCat[ST_RESTORE_CATEGORIES.MOVING_UI].endpoint).toBe(ST_ENDPOINTS.movingUiSave);
    expect(byCat[ST_RESTORE_CATEGORIES.QUICK_REPLIES].endpoint).toBe(ST_ENDPOINTS.quickRepliesSave);
    expect(byCat[ST_RESTORE_CATEGORIES.BACKGROUNDS].endpoint).toBe(ST_ENDPOINTS.backgroundsUpload);
    expect(byCat[ST_RESTORE_CATEGORIES.USER_AVATARS].endpoint).toBe(ST_ENDPOINTS.avatarsUpload);
    expect(byCat[ST_RESTORE_CATEGORIES.USER_IMAGES].endpoint).toBe(ST_ENDPOINTS.imagesUpload);
    expect(byCat[ST_RESTORE_CATEGORIES.SETTINGS].endpoint).toBe(ST_ENDPOINTS.settingsSave);
    expect(byCat[ST_RESTORE_CATEGORIES.SECRETS].endpoint).toBe(ST_ENDPOINTS.secretsWrite);
  });

  it('每个 op 都携带 §1.2 全部字段', () => {
    const { ops } = buildStRestorePlan([entry('worlds/w.json')], { layout: 'st' });
    for (const op of ops) {
      for (const field of ['category', 'endpoint', 'method', 'kind', 'path', 'dataKind', 'dependsOn']) {
        expect(op).toHaveProperty(field);
      }
      expect(Array.isArray(op.dependsOn)).toBe(true);
    }
  });

  it('settings 必须先 GET 再 POST（整文件覆盖，直接 PUT 会清空当前设置）', () => {
    const { ops } = buildStRestorePlan([entry('settings.json')], { layout: 'st' });
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe(ST_OP_KINDS.SETTINGS_MERGE);
    expect(ops[0].dependsOn).toContain(ST_ENDPOINTS.settingsGet);
    expect(ops[0].dependsOn).not.toContain(ST_ENDPOINTS.settingsSave);
  });

  it('聊天依赖角色卡导入（目录归属确定性）', () => {
    const { ops } = buildStRestorePlan([entry('chats/C/1.jsonl')], { layout: 'st' });
    expect(ops[0].dependsOn).toContain(ST_ENDPOINTS.charactersImport);
  });

  it('群组元数据依赖世界书先落盘', () => {
    const { ops } = buildStRestorePlan([entry('groups/g.json')], { layout: 'st' });
    expect(ops[0].dependsOn).toContain(ST_ENDPOINTS.worldinfoEdit);
  });
});

describe('buildStRestorePlan · 有序性', () => {
  it('设置先于聊天，角色卡先于聊天', () => {
    const { ops } = buildStRestorePlan([
      entry('chats/C/1.jsonl'),
      entry('characters/C.png'),
      entry('settings.json'),
    ], { layout: 'st' });
    const order = ops.map((op) => op.category);
    expect(order.indexOf(ST_RESTORE_CATEGORIES.SETTINGS))
      .toBeLessThan(order.indexOf(ST_RESTORE_CATEGORIES.CHARACTERS));
    expect(order.indexOf(ST_RESTORE_CATEGORIES.CHARACTERS))
      .toBeLessThan(order.indexOf(ST_RESTORE_CATEGORIES.CHATS));
  });

  it('同输入同输出（稳定排序，可重放）', () => {
    const input = [entry('worlds/b.json'), entry('worlds/a.json'), entry('themes/t.json')];
    const a = buildStRestorePlan(input, { layout: 'st' });
    const b = buildStRestorePlan(input, { layout: 'st' });
    expect(a.ops.map((o) => o.path)).toEqual(b.ops.map((o) => o.path));
  });
});

describe('buildStRestorePlan · skipped 绝不静默', () => {
  it('附件 / 扩展 / 派生缓存 / 备份 / 根散文件一律进 skipped 并带原因', () => {
    const plan = buildStRestorePlan([
      entry('assets/bgm/a.mp3'),
      entry('user/files/doc.pdf'),
      entry('extensions/foo/index.js'),
      entry('public/scripts/extensions/third-party/x/index.js'),
      entry('thumbnails/t.png'),
      entry('vectors/v.json'),
      entry('backups/b.json'),
      entry('content.log'),
    ], { layout: 'st' });

    expect(plan.ops).toEqual([]);
    expect(plan.skipped).toHaveLength(8);
    for (const item of plan.skipped) {
      expect(item.reason).toBeTruthy();
      expect(item.reasonText).toBeTruthy();
      expect(Object.values(ST_SKIP_REASONS)).toContain(item.reason);
    }
    const byPath = Object.fromEntries(plan.skipped.map((s) => [s.path, s.reason]));
    expect(byPath['assets/bgm/a.mp3']).toBe(ST_SKIP_REASONS.ASSET_NO_UPLOAD);
    expect(byPath['extensions/foo/index.js']).toBe(ST_SKIP_REASONS.EXTENSION_NEEDS_GIT);
    expect(byPath['thumbnails/t.png']).toBe(ST_SKIP_REASONS.DERIVED_CACHE);
    expect(byPath['backups/b.json']).toBe(ST_SKIP_REASONS.BACKUP_SNAPSHOT);
    expect(byPath['content.log']).toBe(ST_SKIP_REASONS.NO_ENDPOINT);
  });

  it('非法路径被拒绝而不是被写进计划', () => {
    const plan = buildStRestorePlan([
      entry('../etc/passwd'),
      entry('/absolute/path'),
      entry('C:/windows/system32'),
      entry('charset/ok.json'),
    ], { layout: 'st' });
    expect(plan.skipped.map((s) => s.reason)).toContain(ST_SKIP_REASONS.UNSAFE_PATH);
    expect(plan.ops.every((op) => !op.path.includes('..'))).toBe(true);
  });

  it('counts 如实反映总量 / 计划数 / 跳过数', () => {
    const plan = buildStRestorePlan([
      entry('worlds/w.json'),
      entry('assets/a.png'),
      entry('characters/c.png'),
    ], { layout: 'st' });
    expect(plan.counts.total).toBe(3);
    expect(plan.counts.planned).toBe(2);
    expect(plan.counts.skipped).toBe(1);
    expect(plan.counts.byCategory[ST_RESTORE_CATEGORIES.LOREBOOKS]).toBe(1);
    expect(plan.counts.byCategory[ST_RESTORE_CATEGORIES.CHARACTERS]).toBe(1);
    expect(plan.counts.byCategory['assets:skipped']).toBe(1);
  });
});

describe('buildStRestorePlan · 跨族隔离（C-1 / C-2 缺陷回归）', () => {
  it('非 ST 布局一律全部 skipped，零写入计划', () => {
    for (const layout of ['tt', 'pt', 'pt-native', 'unknown', '']) {
      const plan = buildStRestorePlan([entry('worlds/w.json'), entry('settings.json')], { layout });
      expect(plan.ops).toEqual([]);
      expect(plan.skipped.every((s) => s.reason === ST_SKIP_REASONS.UNSUPPORTED_LAYOUT)).toBe(true);
    }
  });

  it("'l' 与 'st' 同属摊平布局，均放行", () => {
    for (const layout of ['st', 'l']) {
      const plan = buildStRestorePlan([entry('worlds/w.json')], { layout });
      expect(plan.ops).toHaveLength(1);
    }
  });

  it('重复条目只计划一次（避免重复调端点）', () => {
    const plan = buildStRestorePlan([
      entry('worlds/W.json'),
      entry('worlds/w.json'),
    ], { layout: 'st' });
    expect(plan.ops).toHaveLength(1);
  });
});

describe('buildStRestorePlan · 选项', () => {
  it('includeSecrets=false 时密钥进 skipped', () => {
    const plan = buildStRestorePlan([entry('secrets.json')], { layout: 'st', includeSecrets: false });
    expect(plan.ops).toEqual([]);
    expect(plan.skipped[0].path).toBe('secrets.json');
  });

  it('canRestore 额外判据可拒绝条目', () => {
    const plan = buildStRestorePlan(
      [entry('worlds/w.json'), entry('characters/c.png')],
      { layout: 'st', canRestore: (p) => !p.startsWith('characters/') },
    );
    expect(plan.ops.map((o) => o.path)).toEqual(['worlds/w.json']);
    expect(plan.skipped[0].path).toBe('characters/c.png');
  });

  it('空输入 / 非数组输入返回空计划而不抛错', () => {
    for (const input of [[], null, undefined, 'x', 42]) {
      const plan = buildStRestorePlan(input, { layout: 'st' });
      expect(plan.ops).toEqual([]);
      expect(plan.counts.planned).toBe(0);
    }
  });
});

describe('isSafeRestorePath', () => {
  it('接受正常相对路径', () => {
    for (const p of ['settings.json', 'chats/a/1.jsonl', 'worlds/w.json']) {
      expect(isSafeRestorePath(p)).toBe(true);
    }
  });

  it('拒绝绝对路径 / 盘符 / 反斜杠 / .. / 控制字符 / 空段', () => {
    for (const p of ['/a', 'C:/a', 'a\\b', '../a', 'a//b', '', 'a/\u0001b']) {
      expect(isSafeRestorePath(p)).toBe(false);
    }
  });
});

describe('describeStRestoreCapability · 与能力矩阵同源', () => {
  it('自述与 HOST_MATRIX.st 完全一致', () => {
    const self = describeStRestoreCapability();
    expect(self.bulkRestore).toBe(HOST_MATRIX.st.bulkRestore);
    expect(self.itemRestore).toBe(HOST_MATRIX.st.itemRestore);
    expect(self.granularity).toBe(HOST_MATRIX.st.granularity);
    expect(self.excluded).toEqual(HOST_MATRIX.st.excluded);
    expect(Object.isFrozen(self)).toBe(true);
  });
});

describe('端点与数据形态常量', () => {
  it('端点全为 ST 原生相对路径', () => {
    for (const endpoint of Object.values(ST_ENDPOINTS)) {
      expect(endpoint.startsWith('/api/')).toBe(true);
    }
  });

  it('dataKind 覆盖 json / jsonl / binary', () => {
    expect(Object.values(ST_DATA_KINDS)).toEqual(
      expect.arrayContaining(['json', 'jsonl', 'binary']),
    );
  });
});

/* ───── 与离线同构真源 src/shared/kb/ 的对齐（审计 C.2 / C.3） ─────
 * KB 是「帮助 / Docs / 能力矩阵」的唯一真源，core 的声明表必须与它逐字段一致，
 * 否则会出现「帮助里说 ST 能分项回灌、实际代码里说不能」这类口径分裂。
 * 这里做双向断言：任一侧先改都会立刻红，逼迫两边同步。 */

describe('HOST_MATRIX 与 src/shared/kb 同源一致', () => {
  it('toKbHostEntry 与 KB_HOSTS 逐字段相等（四宿主）', async () => {
    const { KB_HOSTS } = await import('../src/shared/kb/generated.js');
    for (const host of ['st', 'luker', 'tt', 'pt']) {
      const mine = toKbHostEntry(host);
      expect(mine, `${host} 必须能转成 KB 形状`).not.toBeNull();
      // KB 条目可能含 notes（纯文案）等本模块不负责的字段，逐键比对而非整体深比。
      for (const [key, value] of Object.entries(mine)) {
        expect(KB_HOSTS[host], `${host}.${key} 在 KB_HOSTS 中必须存在`).toHaveProperty(key);
        expect(KB_HOSTS[host][key], `${host}.${key} 与 KB 不一致`).toEqual(value);
      }
    }
  });

  it('excluded ↔ excludedCategories 别名覆盖全部差异', async () => {
    const { KB_HOSTS } = await import('../src/shared/kb/generated.js');
    for (const host of ['st', 'luker', 'tt', 'pt']) {
      const cap = getHostCapabilities(host);
      const kbKey = KB_FIELD_ALIASES.excluded;
      expect(KB_HOSTS[host]).toHaveProperty(kbKey);
      expect(KB_HOSTS[host][kbKey]).toEqual(cap.excluded);
    }
  });

  it('未知平台不得转成 KB 条目（不伪造）', () => {
    for (const platform of ['standalone', 'unknown', '', 'constructor']) {
      expect(toKbHostEntry(platform)).toBeNull();
    }
  });

  it('KB_ERROR_CODES 与 core 错误码集合双向一致（C.3）', async () => {
    const { KB_ERROR_CODES } = await import('../src/shared/kb/generated.js');
    const { DIAG_CODES } = await import('../src/core/task-diagnostics.js');
    const { ERROR_CODES } = await import('../src/core/error-codec.js');
    const mine = new Set([...Object.values(DIAG_CODES), ...Object.values(ERROR_CODES)]);
    const kb = new Set(KB_ERROR_CODES);
    expect([...mine].filter((code) => !kb.has(code))).toEqual([]);
    expect([...kb].filter((code) => !mine.has(code))).toEqual([]);
  });
});
