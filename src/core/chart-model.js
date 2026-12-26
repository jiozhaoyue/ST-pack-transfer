/**
 * 存储图表 · 纯逻辑模型（无 DOM）
 *
 * 职责：把 `plan-preview.js` 产出的真实计划（`categories[].items[]`）折叠成
 * demo 定稿的树结构，并提供三态、勾选汇总、分卷与包名折行判定。
 *
 * 分层（L1-MR-6）：本文件必须能在 Node/Vitest 直接跑，不碰 `window` / `document`。
 * 渲染在 `src/ui/chart-view.js`。
 */

import { isTavernBuiltinAsset } from './builtin-assets.js';
import { AVAILABILITY, deriveExtensionEntry } from './extension-manifest.js';
import { EXTENSION_MODES, GIT_MODES } from './export-modes.js';

export { EXTENSION_MODES, GIT_MODES };

/** 建议保留度（与 demo 的四种图例一一对应）。 */
export const SUGGEST = Object.freeze({
  KEEP: 'keep',
  OPTIONAL: 'optional',
  DROP: 'drop',
  UNKNOWN: 'unknown',
});

/** 分卷单卷容量上下限（MB）。低于下限没有意义，高于上限没必要再拆。 */
export const SPLIT_MIN = 32;
export const SPLIT_MAX = 2048;

/**
 * 一级分组定义（顺序即展示顺序）。
 * 依据父 PRD 附录 A 的真实备份包结构与 R2.3「不得出现其它」。
 */
export const CHART_GROUPS = Object.freeze([
  { key: 'chats', label: '聊天记录', icon: 'chat', suggest: SUGGEST.KEEP },
  { key: 'characters', label: '角色卡', icon: 'user', suggest: SUGGEST.KEEP },
  { key: 'lorebooks', label: '世界书', icon: 'book', suggest: SUGGEST.KEEP },
  { key: 'attachments', label: '附件', icon: 'folder', suggest: SUGGEST.KEEP },
  { key: 'presets', label: '预设配置', icon: 'sliders', suggest: SUGGEST.KEEP },
  { key: 'settings', label: '系统设置', icon: 'gear', suggest: SUGGEST.KEEP },
  { key: 'secrets', label: 'API 密钥', icon: 'key', suggest: SUGGEST.KEEP },
  { key: 'extensions', label: '扩展', icon: 'puzzle', suggest: SUGGEST.KEEP },
  { key: 'vectors', label: '向量库', icon: 'db', suggest: SUGGEST.OPTIONAL },
  { key: 'private', label: '宿主私有配置', icon: 'lock', suggest: SUGGEST.KEEP },
  { key: 'backups', label: '备份快照', icon: 'archive', suggest: SUGGEST.DROP },
  { key: 'cache', label: '派生缓存', icon: 'bolt', suggest: SUGGEST.DROP },
  { key: 'native', label: '原生资产', icon: 'shield', suggest: SUGGEST.DROP },
  { key: 'unknown', label: '未识别', icon: 'unknown', suggest: SUGGEST.UNKNOWN },
]);

const GROUP_BY_KEY = new Map(CHART_GROUPS.map((g) => [g.key, g]));

/** 类目 → 一级分组（与上游宿主类目 1:1 对齐，禁止合并预设/设置或把 API 密钥塞入宿主私有配置） */
const CATEGORY_GROUP = Object.freeze({
  chats: 'chats',
  characters: 'characters',
  lorebooks: 'lorebooks',
  assets: 'attachments',
  presets: 'presets',
  settings: 'settings',
  secrets: 'secrets',
  extensions: 'extensions',
  globalExtensions: 'extensions',
  vectors: 'vectors',
  backups: 'backups',
  cache: 'cache',
  appPrivate: 'private',
  other: 'unknown',
});

/** 宿主私有件判据：仅限 Luker 边车、TT 应用私有目录与 _compat 隔离区；secrets.json 属于独立 API 密钥，严禁归入私有配置。 */
export function isPrivateConfigPath(path) {
  const p = String(path || '');
  return p.includes('.luker-state.')
    || p.startsWith('_tauritavern/')
    || p.startsWith('data/_tauritavern/')
    || p.startsWith('_compat/')
    || p.includes('/_compat/');
}

/**
 * 判定条目的分组键。
 * 私有件优先（R12.3：同一文件不得在两个节点下重复计数）。
 * @param {{category?: string, hubPath?: string, sourcePath?: string}} item
 */
export function groupKeyOf(item) {
  const path = item.hubPath || item.sourcePath || '';
  if (isPrivateConfigPath(path)) return 'private';
  // 酒馆原生默认资产单独成组：正向勾选=保留，取消=不打包（不是「清理」反向开关）
  if (isTavernBuiltinAsset(path)) return 'native';
  return CATEGORY_GROUP[item.category] || 'unknown';
}

/** 建议保留度：显式丢弃类一律 drop；可选类 optional；其余 keep。 */
function suggestOf(groupKey, item) {
  if (item && item.rawAction === 'DROP') return SUGGEST.DROP;
  const group = GROUP_BY_KEY.get(groupKey);
  return group ? group.suggest : SUGGEST.UNKNOWN;
}

/** 去掉一级前缀后的展示路径。 */
function relPathOf(path) {
  const p = String(path || '').replace(/\\/g, '/');
  const idx = p.indexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p;
}

/**
 * 体积格式化：**实现唯一真源在 `format-model.js`**。
 *
 * ⚠️ 这里必须同时 `import` 一份本地绑定：`export { … } from` 只做转发、
 * 不在本模块作用域创建绑定，而本文件内部的建树 / 分卷逻辑仍直接调用 `toMb` / `fmtMB`
 * （首版只写重导出，导致 `toMb is not defined`，由 `test/demo-tree.test.js` 当场抓出）。
 */
import { fmtMB, toMb } from './format-model.js';

export { fmtMB, toMb };

/**
 * 同构占用条模型（唯一计算源）。
 *
 * 为什么必须有它（2026-12-08 主人明令）：同一件事「已用 / 总量」在三个地方
 * 各算了一套百分比与颜色分级 —— 工作台配额条 `#quota-head`、存储审查堆叠条
 * `#si-bar`、数据包卡片 `.vol-chart`。三套实现必然漂移：同一份数据在配额条显示
 * 82% 未告警、在审查面板却已红色。本函数把**占比 / 最小可视兜底 / 剩余段 /
 * 告警级别 / Top-N 归并**收成一份纯逻辑，三处只负责把结果画成自己的 DOM。
 *
 * 语义约定（冻结）：
 * 1. `pct` 之和（含 `remainder` 段）恒为 100（保留两位小数，末段吸收舍入误差）；
 * 2. 极小项不消失：低于 `minSegmentPct` 的段按该下限绘制，但 `exactPct` 保留真实占比，
 *    且 tooltip 用它 —— 视觉放大不得改变读数（G-34 数据同源）；
 * 3. `totalBytes` 缺省或非正时：`denominator = 各项之和`，`unknownTotal = true`，
 *    不输出剩余段（没有总量就没有「剩余」可言，禁止假 0）；
 * 4. 告警级别只按**真实占比**判定（`usedPct`），与视觉放大无关；
 * 5. Top-N 归并只影响 `segments` 的呈现粒度，`totals` 永远反映全部输入。
 *
 * @param {Array<{id?: string, label?: string, bytes?: number, value?: number, mb?: number}>} items
 *   每项体积，`bytes` 优先；兼容 `value` / `mb`（MB）。
 * @param {object} [options]
 * @param {number} [options.totalBytes] 总量；<=0 或缺省视为未知
 * @param {number} [options.minSegmentPct=0.6] 极小项最小可视占比（0 表示不兜底）
 * @param {number} [options.topN=0] 只保留前 N 项，其余归并为 others（0 表示不归并）
 * @param {number} [options.warnPct=80] 告警阈值（用于 level=warn）
 * @param {number} [options.dangerPct=95] 危险阈值（用于 level=danger）
 * @returns {{
 *   segments: Array<{id: string, label: string, bytes: number, exactPct: number, pct: number,
 *     kind: 'item'|'others'|'remainder', colorIndex: number}>,
 *   totals: {usedBytes: number, totalBytes: number|null, freeBytes: number|null,
 *     usedPct: number, unknownTotal: boolean},
 *   level: 'ok'|'warn'|'danger'|'unknown',
 *   hasRemainder: boolean,
 * }}
 */
export function buildUsageBarModel(items, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const minSegmentPct = Number.isFinite(opts.minSegmentPct) ? Math.max(0, opts.minSegmentPct) : 0.6;
  const topN = Number.isFinite(opts.topN) ? Math.max(0, Math.trunc(opts.topN)) : 0;
  const warnPct = Number.isFinite(opts.warnPct) ? opts.warnPct : 80;
  const dangerPct = Number.isFinite(opts.dangerPct) ? opts.dangerPct : 95;

  const bytesOf = (item) => {
    if (!item || typeof item !== 'object') return 0;
    if (Number.isFinite(item.bytes)) return Math.max(0, Number(item.bytes));
    if (Number.isFinite(item.value)) return Math.max(0, Number(item.value));
    if (Number.isFinite(item.mb)) return Math.max(0, Number(item.mb) * 1024 * 1024);
    return 0;
  };

  const list = (Array.isArray(items) ? items : [])
    .map((item, index) => ({
      id: String(item?.id ?? index),
      label: String(item?.label ?? item?.name ?? ''),
      bytes: bytesOf(item),
    }))
    .filter((item) => item.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);

  const usedBytes = list.reduce((sum, item) => sum + item.bytes, 0);
  const declared = Number(opts.totalBytes);
  const unknownTotal = !Number.isFinite(declared) || declared <= 0;
  const totalBytes = unknownTotal ? null : declared;
  // 未知总量时以「各项之和」为分母：百分比在条内自洽，但不输出剩余段也不声称这是配额。
  const denominator = unknownTotal ? usedBytes : totalBytes;
  const freeBytes = unknownTotal ? null : Math.max(0, totalBytes - usedBytes);
  const usedPct = denominator > 0 ? Math.min(100, (usedBytes / denominator) * 100) : 0;

  // Top-N 归并：只影响呈现粒度。
  let visible = list;
  let othersBytes = 0;
  let othersCount = 0;
  if (topN > 0 && list.length > topN) {
    visible = list.slice(0, topN);
    const rest = list.slice(topN);
    othersBytes = rest.reduce((sum, item) => sum + item.bytes, 0);
    othersCount = rest.length;
  }

  const toExact = (bytes) => (denominator > 0 ? (bytes / denominator) * 100 : 0);

  /** 视觉最小兜底：只放大显示宽度，不改 exactPct。 */
  const withMinWidth = (rows, budget) => {
    const out = rows.map((row) => ({ ...row, pct: row.exactPct }));
    if (!(minSegmentPct > 0) || !(budget > 0)) return out;
    // 逐轮提升低于下限的段，直到预算用尽（或全部达标），避免一次性抬升后总和超过 100。
    for (let guard = 0; guard < out.length + 1; guard += 1) {
      const deficit = out.reduce(
        (sum, row) => sum + (row.pct < minSegmentPct ? minSegmentPct - row.pct : 0),
        0,
      );
      if (deficit <= 0) break;
      const donors = out.filter((row) => row.pct > minSegmentPct);
      const donorExtra = donors.reduce((sum, row) => sum + (row.pct - minSegmentPct), 0);
      if (donorExtra <= 0) break;
      const take = Math.min(deficit, donorExtra);
      for (const row of donors) {
        const share = ((row.pct - minSegmentPct) / donorExtra) * take;
        row.pct = Math.max(minSegmentPct, row.pct - share);
      }
      for (const row of out) {
        if (row.pct < minSegmentPct) row.pct = Math.min(minSegmentPct, row.pct + take);
      }
      break;
    }
    return out;
  };

  const itemRows = visible.map((item, index) => ({
    id: item.id,
    label: item.label,
    bytes: item.bytes,
    exactPct: toExact(item.bytes),
    pct: 0,
    kind: 'item',
    colorIndex: index + 1,
  }));

  const othersRow = othersBytes > 0
    ? {
      id: 'others',
      label: '',
      bytes: othersBytes,
      exactPct: toExact(othersBytes),
      pct: 0,
      kind: 'others',
      colorIndex: 0,
      count: othersCount,
    }
    : null;

  const remainderPct = freeBytes === null ? 0 : toExact(freeBytes);
  // 空输入不产出剩余段：UI 要据此显示「空态引导」而不是一条 100% 的灰条
  // （2026-12-08 明令：全部取消勾选时必须给清晰空态文案，不是空洞灰条）。
  const hasAnyItem = list.length > 0;
  const remainderRow = hasAnyItem && freeBytes !== null && freeBytes > 0
    ? {
      id: 'remainder',
      label: '',
      bytes: freeBytes,
      exactPct: remainderPct,
      pct: 0,
      kind: 'remainder',
      colorIndex: 0,
    }
    : null;

  // 剩余段不参与最小宽度兜底：把「空」放大成有颜色的段会误导用户。
  const itemBudget = itemRows.reduce((sum, row) => sum + row.exactPct, 0)
    + (othersRow ? othersRow.exactPct : 0);
  const scaled = withMinWidth(othersRow ? [...itemRows, othersRow] : itemRows, itemBudget);
  const scaledById = new Map(scaled.map((row) => [row.id, row.pct]));
  const segments = [
    ...itemRows.map((row) => ({ ...row, pct: scaledById.get(row.id) ?? row.exactPct })),
  ];
  if (othersRow) segments.push({ ...othersRow, pct: scaledById.get('others') ?? othersRow.exactPct });
  if (remainderRow) segments.push({ ...remainderRow, pct: remainderRow.exactPct });

  // 末段吸收舍入误差：保证 pct 之和为 100（有剩余段时误差落在剩余段）。
  if (segments.length) {
    const sum = segments.reduce((acc, row) => acc + row.pct, 0);
    const drift = Math.round((100 - sum) * 100) / 100;
    if (drift !== 0) {
      const target = [...segments].reverse().find((row) => row.kind === 'remainder')
        || [...segments].reverse().find((row) => row.kind === 'others')
        || segments[segments.length - 1];
      target.pct = Math.max(0, Math.round((target.pct + drift) * 100) / 100);
    }
  }

  const level = unknownTotal
    ? 'unknown'
    : (usedPct >= dangerPct ? 'danger' : (usedPct >= warnPct ? 'warn' : 'ok'));

  return {
    segments,
    totals: {
      usedBytes,
      totalBytes,
      freeBytes,
      usedPct: Math.round(usedPct * 100) / 100,
      unknownTotal,
    },
    level,
    hasRemainder: Boolean(remainderRow),
  };
}

/**
 * 把真实计划折叠成图表树。
 *
 * @param {{categories?: Record<string, {items?: Array<object>}>}} plan
 * @param {{groupOrder?: string[]}} [opts]
 * @returns {Array<object>} 一级节点数组
 */
export function buildChartTree(plan, opts = {}) {
  const groups = new Map();
  const seen = new Set();

  for (const [categoryKey, bucket] of Object.entries(plan?.categories || {})) {
    for (const item of bucket?.items || []) {
      const path = item.hubPath || item.sourcePath || '';
      if (!path || seen.has(path)) continue; // 去重：同一文件只计一次
      seen.add(path);
      const groupKey = groupKeyOf({ ...item, category: item.category || categoryKey });
      if (!groups.has(groupKey)) groups.set(groupKey, { def: GROUP_BY_KEY.get(groupKey) || GROUP_BY_KEY.get('unknown'), items: [] });
      groups.get(groupKey).items.push(item);
    }
  }

  const order = opts.groupOrder || CHART_GROUPS.map((g) => g.key);
  const nodes = [];
  for (const key of order) {
    const bucket = groups.get(key);
    if (!bucket || bucket.items.length === 0) continue;
    nodes.push(buildGroupNode(bucket.def, bucket.items));
  }
  return nodes;
}

/** 构建一个一级分组节点（内部按目录分层）。 */
function buildGroupNode(def, items) {
  return buildGroupNodeFromItems(def, items);
}

/**
 * 由条目构建一级分组节点。合并模式复用同一实现，因此叶子 id / 体积口径
 * 都可以经 `opts` 注入，避免出现「两套建树逻辑各说各话」。
 *
 * @param {object} def 一级组定义（`CHART_GROUPS` 的一项）
 * @param {Array<object>} items
 * @param {{pathOf?:Function, mbOf?:Function, idOf?:Function, extraOf?:Function}} [opts]
 */
export function buildGroupNodeFromItems(def, items, opts = {}) {
  const pathOf = opts.pathOf || ((item) => item.hubPath || item.sourcePath || '');
  const mbOf = opts.mbOf || ((item) => toMb(item.sizeBytes));
  const idOf = opts.idOf || ((_item, path) => `leaf:${path}`);
  const extraOf = opts.extraOf || (() => ({}));
  const root = {
    id: `group:${def.key}`,
    label: def.label,
    icon: def.icon,
    suggest: def.suggest,
    children: [],
    mb: 0,
    leaf: false,
  };
  const dirIndex = new Map(); // relPath -> node

  for (const item of items) {
    const path = pathOf(item);
    const rel = relPathOf(path);
    const parts = rel.split('/').filter(Boolean);
    const fileName = parts.pop() || rel;
    let container = root.children;
    let prefix = '';
    for (const seg of parts) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const key = `${def.key}:${prefix}`;
      let dir = dirIndex.get(key);
      if (!dir) {
        dir = {
          id: `dir:${key}`,
          label: seg,
          icon: 'folder',
          suggest: def.suggest,
          children: [],
          mb: 0,
          leaf: false,
        };
        dirIndex.set(key, dir);
        container.push(dir);
      }
      container = dir.children;
    }
    container.push({
      id: idOf(item, path),
      label: fileName,
      icon: 'file',
      suggest: suggestOf(def.key, item),
      children: [],
      mb: mbOf(item),
      leaf: true,
      path,
      selected: item.selected !== false,
      checked: item.selected !== false,
      action: item.action || '',
      privateConfig: def.key === 'private',
      ...extraOf(item),
    });
  }

  recomputeMb(root);
  return root;
}

/** 自底向上重算体积。 */
export function recomputeMb(node) {
  if (!node.children || node.children.length === 0) return node.mb || 0;
  node.mb = node.children.reduce((sum, child) => sum + recomputeMb(child), 0);
  return node.mb;
}

/** 遍历所有节点。 */
export function walk(nodes, fn) {
  for (const node of nodes || []) {
    fn(node);
    walk(node.children, fn);
  }
}

/* ── 角色卡 ↔ 聊天记录联动（纯函数；只做匹配与建议，不删改任何文件） ── */

/** 取 hub 路径中 `dir/` 之后的部分；无该目录返回 ''。 */
function tailOf(path, dir) {
  const p = String(path || '').replace(/\\/g, '/');
  const marker = `/${dir}/`;
  const at = p.lastIndexOf(marker);
  if (at >= 0) return p.slice(at + marker.length);
  return p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : '';
}

/** 角色卡基名（去扩展名）；`characters/` 下的一级文件才认。 */
export function characterBaseName(path) {
  const tail = tailOf(path, 'characters');
  if (!tail || tail.includes('/')) return '';
  return tail.replace(/\.[^./]+$/, '');
}

/** 聊天所属角色名：`chats/<name>/…` → `<name>`，其它返回 ''。 */
export function chatOwnerName(path) {
  const parts = tailOf(path, 'chats').split('/').filter(Boolean);
  return parts.length >= 2 ? parts[0] : '';
}

/** 节点对应的 hub 路径；目录节点没有 path，从 id 反推。 */
export function nodeHubPath(node) {
  if (node && node.path) return node.path;
  const id = (node && node.id) || '';
  const leaf = /^leaf:(.+)$/.exec(id);
  if (leaf) return leaf[1];
  const m = /^dir:[^:]+:(.+)$/.exec(id);
  return m ? m[1] : '';
}

/**
 * 目录节点若是「某角色的聊天根目录」，返回角色名。
 * 兼容两种 id 形态：`dir:chats:chats/Foo`（含分组前缀）与 `dir:chats:Foo`（组内相对）。
 */
export function chatOwnerOfDirNode(node) {
  const m = /^dir:chats:(.+)$/.exec((node && node.id) || '');
  if (!m) return '';
  const parts = m[1].split('/').filter(Boolean);
  const at = parts[0] === 'chats' ? 1 : 0;
  return parts[at] || '';
}

/**
 * 与某节点联动的对端节点。
 * 角色卡 → 该角色的聊天根目录（勾一次带全部聊天）；聊天目录 / 聊天文件 → 对应角色卡。
 */
export function counterpartsOf(nodes, node) {
  const out = [];
  const asChar = characterBaseName(nodeHubPath(node));
  if (asChar) {
    walk(nodes, (n) => {
      if (n !== node && chatOwnerOfDirNode(n) === asChar) out.push(n);
    });
    return out;
  }
  const asChat = chatOwnerOfDirNode(node) || chatOwnerName(nodeHubPath(node));
  if (asChat) {
    walk(nodes, (n) => {
      if (n !== node && characterBaseName(nodeHubPath(n)) === asChat) out.push(n);
    });
  }
  return out;
}

/**
 * 给无法配对的角色卡 / 聊天目录打上「未匹配」标记（只写 note，不动勾选）。
 * 配得上的一律不加标记，避免刷屏。
 */
export function annotateChatLinks(nodes, unmatchedLabel) {
  const chars = new Set();
  const owners = new Set();
  walk(nodes, (n) => {
    const c = characterBaseName(nodeHubPath(n));
    if (c) chars.add(c);
    const d = chatOwnerOfDirNode(n);
    if (d) owners.add(d);
  });
  const lower = (set) => new Set([...set].map((s) => s.toLowerCase()));
  const charsLower = lower(chars);
  const ownersLower = lower(owners);
  const has = (name, exact, loose) => exact.has(name) || loose.has(name.toLowerCase());
  walk(nodes, (n) => {
    if (n.note) return;
    const c = characterBaseName(nodeHubPath(n));
    if (c) {
      if (!has(c, owners, ownersLower)) n.note = unmatchedLabel;
      return;
    }
    const d = chatOwnerOfDirNode(n);
    if (d && !has(d, chars, charsLower)) n.note = unmatchedLabel;
  });
}

/** 收集所有叶子。 */
export function leavesOf(nodes) {
  const out = [];
  walk(nodes, (node) => { if (node.leaf) out.push(node); });
  return out;
}

/** 叶子 id → 选中态 */
export function selectionFromTree(nodes) {
  const map = new Map();
  for (const leaf of leavesOf(nodes)) map.set(leaf.path, leaf.selected !== false);
  return map;
}

/**
 * 把选中态应用回树（供渲染前三态计算）。
 * @param {Array<object>} nodes
 * @param {Map<string, boolean>} selection
 */
export function applySelection(nodes, selection) {
  const visit = (node) => {
    if (node.leaf) {
      node.checked = selection.has(node.path) ? !!selection.get(node.path) : node.selected !== false;
      node.indeterminate = false;
      return node.checked;
    }
    const states = (node.children || []).map(visit);
    const all = states.length > 0 && states.every(Boolean);
    const none = states.length > 0 && states.every((v) => !v);
    node.checked = all;
    node.indeterminate = !all && !none;
    return all;
  };
  for (const node of nodes || []) visit(node);
}

/** 按 id 查节点（深度优先）。 */
export function findNode(nodes, id) {
  for (const node of nodes || []) {
    if (node.id === id) return node;
    const hit = findNode(node.children, id);
    if (hit) return hit;
  }
  return null;
}

/**
 * 从图表节点派生转换器 options（纯函数）。
 *
 * 正向语义：组内任一叶子被勾选 ⇒ 该维度包含；`native` 组反过来映射
 * `pruneBuiltinAssets`（勾选=保留原生资产 ⇒ 不清理）。
 */
export function deriveExportOptions({ nodes = [], isChecked = () => false, ui = {} } = {}) {
  const anyChecked = (groupId) => {
    const group = findNode(nodes, groupId);
    if (!group) return false;
    return leavesOf([group]).some((leaf) => isChecked(leaf));
  };
  const target = String(ui.target || '').toLowerCase();
  const isTt = target === 'tt' || target === 'tauritavern';
  const isLuker = target === 'l' || target === 'luker';
  const compression = Number(ui.compression);
  return {
    compressionLevel: Number.isFinite(compression) ? compression : 5,
    extensionMode: ui.extensionMode === EXTENSION_MODES.MANIFEST ? EXTENSION_MODES.MANIFEST : EXTENSION_MODES.FULL,
    gitMode: [GIT_MODES.KEEP, GIT_MODES.MINIMAL, GIT_MODES.STRIP].includes(ui.gitMode) ? ui.gitMode : GIT_MODES.KEEP,
    keepDevFiles: !!ui.keepDev,
    // 存储引擎只对 Luker 目标有意义；其他目标一律不带，避免把无关选项传进转换管线。
    engine: isLuker ? String(ui.engine || '') : '',
    engineHandle: isLuker ? String(ui.engineHandle || '') : '',
    includeBackups: anyChecked('group:backups'),
    includeCache: anyChecked('group:cache'),
    includeAppPrivate: isTt && anyChecked('group:private'),
    pruneBuiltinAssets: !anyChecked('group:native'),
  };
}

/**
 * 由图表勾选派生**类目级**选择（供存储引擎互转使用）。
 *
 * 为什么需要：引擎侧数据（settings / presets / worlds / chats）在包内不是普通文件，
 * 不受 `excludedPaths` 约束；若不带类目选择，用户取消勾选的聊天仍会被写进转储。
 * 分组归属与 `CATEGORY_GROUP` 一致：settings 与 presets 同属「预设与设置」组。
 */
export function deriveCategorySelection({ nodes = [], isChecked = () => false } = {}) {
  const anyChecked = (groupId) => {
    const group = findNode(nodes, groupId);
    if (!group) return false;
    return leavesOf([group]).some((leaf) => isChecked(leaf));
  };
  return {
    settings: anyChecked('group:settings'),
    presets: anyChecked('group:presets'),
    secrets: anyChecked('group:secrets'),
    lorebooks: anyChecked('group:lorebooks'),
    chats: anyChecked('group:chats'),
  };
}

function urlHost(url) {
  try { return new URL(url).host; } catch { return ''; }
}

/** 仅清单模式的扩展子树：一行一个扩展（名称 + 来源可用性）。 */
export function manifestExtensionGroup(extensions = []) {
  const entries = (extensions || [])
    .map((input) => deriveExtensionEntry({ ...input, mode: EXTENSION_MODES.MANIFEST }))
    .filter((entry) => entry.name);
  if (entries.length === 0) return null;
  return {
    id: 'group:extensions',
    label: '扩展',
    icon: 'puzzle',
    suggest: SUGGEST.KEEP,
    mb: 0,
    leaf: false,
    children: entries.map((entry) => {
      const installable = entry.availability === AVAILABILITY.INSTALLABLE;
      return {
        id: `ext:${entry.name}`,
        label: entry.displayName || entry.name,
        icon: 'puzzle',
        suggest: installable ? SUGGEST.KEEP : SUGGEST.UNKNOWN,
        children: [],
        mb: 0,
        leaf: true,
        path: `ext:${entry.name}`,
        selected: installable,
        checked: installable,
        badge: installable ? urlHost(entry.url) : '无地址',
        url: entry.url,
        availability: entry.availability,
      };
    }),
  };
}

/** 按扩展模式返回图表树：完整=原始树；仅清单=用扩展条目替换扩展组。 */
export function chartTreeFor(pkg, extensionMode = EXTENSION_MODES.FULL) {
  const nodes = pkg?.nodes || [];
  if (extensionMode !== EXTENSION_MODES.MANIFEST) return nodes;
  const manifest = manifestExtensionGroup(pkg?.extensions || []);
  const idx = nodes.findIndex((node) => node.id === 'group:extensions');
  if (!manifest) return nodes.filter((node) => node.id !== 'group:extensions');
  const out = nodes.slice();
  if (idx >= 0) out[idx] = manifest;
  else out.push(manifest);
  return out;
}

/** 选中汇总（只数叶子）。 */
export function sumSelected(nodes) {
  let mb = 0;
  let count = 0;
  for (const leaf of leavesOf(nodes)) {
    if (leaf.checked) { mb += leaf.mb || 0; count += 1; }
  }
  return { mb: Math.round(mb * 1000) / 1000, count };
}

/**
 * 分卷下钻：某节点比单卷上限大时继续拆到子项。
 * @returns {Array<{path: object[], node: object, mb: number}>}
 */
export function splitChunks(nodes, limit, path = []) {
  const out = [];
  for (const node of nodes || []) {
    if (!node.checked) continue;
    if ((node.mb || 0) > limit && node.children && node.children.length) {
      out.push(...splitChunks(node.children, limit, path.concat([node])));
    } else {
      out.push({ path, node, mb: node.mb || 0 });
    }
  }
  return out;
}

/** 把某卷碎片重建成完整树（祖先按需补出）。 */
export function buildVolumeTree(chunks) {
  const roots = [];
  const index = new Map();
  for (const chunk of chunks) {
    let container = roots;
    let keyPath = '';
    for (const ancestor of chunk.path) {
      keyPath += `/${ancestor.id}`;
      let hit = index.get(keyPath);
      if (!hit) {
        hit = { ...ancestor, children: [], mb: 0 };
        index.set(keyPath, hit);
        container.push(hit);
      }
      container = hit.children;
    }
    container.push({ ...chunk.node, children: (chunk.node.children || []).map((child) => ({ ...child, children: [] })) });
  }
  const recompute = (arr) => {
    for (const node of arr) {
      if (node.children && node.children.length) {
        recompute(node.children);
        node.mb = node.children.reduce((sum, child) => sum + child.mb, 0);
      }
    }
  };
  recompute(roots);
  return roots;
}

/** 解析分卷输入（'' → 0）。 */
export function splitLimitOf(raw) {
  const value = Number(raw);
  if (raw === '' || raw === null || raw === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, value));
}

/**
 * 按单卷上限切分。
 * @param {Array<object>} nodes 已应用选中态的树
 * @param {number} totalMb 整包体积
 * @param {number} limit 单卷上限（0 = 不分卷）
 */
export function volumesOf(nodes, totalMb, limit) {
  if (!limit || totalMb <= limit) {
    return [{ i: 1, n: 1, mb: Math.round(totalMb * 10) / 10, nodes, over: false }];
  }
  const chunks = splitChunks(nodes, limit, []);
  const buckets = [];
  let cur = { mb: 0, chunks: [] };
  for (const chunk of chunks) {
    // 0 字节节点不单独开卷
    if (cur.chunks.length && chunk.mb > 0 && cur.mb + chunk.mb > limit) {
      buckets.push(cur);
      cur = { mb: 0, chunks: [] };
    }
    cur.chunks.push(chunk);
    cur.mb += chunk.mb;
  }
  if (cur.chunks.length) buckets.push(cur);
  return buckets.map((bucket, idx) => ({
    i: idx + 1,
    n: buckets.length,
    mb: Math.round(bucket.mb),
    nodes: buildVolumeTree(bucket.chunks),
    over: bucket.mb > limit + 0.5,
  }));
}

/**
 * 包名折行判定（只允许尾行 ≥ 45% 时折两行）。
 * @param {number} needWidth 整名渲染宽度
 * @param {number} availWidth 可用宽度
 */
export function shouldWrapTwoLines(needWidth, availWidth) {
  const avail = Math.max(1, Number(availWidth) || 1);
  const lines = (Number(needWidth) || 0) / avail;
  return lines > 1.05 && (lines % 1) >= 0.45;
}

/** 两区各自按导入时间编号（删除后不重排）。 */
export function assignSequence(packages) {
  const map = {};
  for (const zone of ['import', 'export']) {
    packages
      .filter((pkg) => pkg.zone === zone)
      .slice()
      .sort((a, b) => (a.ts || 0) - (b.ts || 0))
      .forEach((pkg, idx) => {
        map[pkg.id] = `${zone === 'import' ? '导入' : '导出'}${String(idx + 1).padStart(2, '0')}`;
      });
  }
  return map;
}

/** 序号里的两位数字（压在图标角上）。 */
export function seqNum(label) {
  return String(label || '--').replace(/^(导入|导出)/, '');
}
