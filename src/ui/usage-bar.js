/**
 * 占用条统一渲染辅助（单一真源）。
 *
 * 背景（2026-12-08 用户明令）：工作台配额条 `#quota-head`、存储审查堆叠条 `#si-bar`、
 * 数据包卡片 `.vol-chart` 三处占用显示此前**各写一套**百分比与配色，同一份数据在
 * 三处能显示出不同比例。`src/core/chart-model.js` 的 `buildUsageBarModel()` 已把
 * 分段/剩余段/告警分级/最小可视宽度收敛成同构模型，本模块负责把它**渲染**出来，
 * 三处调用方只传入自己的条目与总量，不再自己算百分比。
 *
 * 纪律：
 * - 本模块**不读 DOM、不碰 state**，只把模型转成 HTML 片段（可单测）；
 * - 颜色只用既有 `--vc-*` 调色板与宿主 `--SmartTheme*` 派生令牌，不新增硬编码色值；
 * - 极小项最小宽度兜底、剩余空间段、告警配色、空态引导**全部由模型决定**，
 *   渲染层不许再改比例（改比例就等于又造了第二套真源）。
 *
 * @module src/ui/usage-bar
 */

import { buildUsageBarModel } from '../core/chart-model.js';
import { escapeHtml } from './escape.js';

/** 调色板大小，与 `style.css` 的 `.vc-c1..12` 逐字对齐。 */
export const USAGE_PALETTE_SIZE = 12;

/**
 * 段序号 → 调色板类名（1..12 循环）。
 * @param {number} index
 * @returns {string}
 */
export function usageColorClass(index) {
  const n = Math.max(1, Math.trunc(Number(index) || 1));
  return 'vc-c' + ((n - 1) % USAGE_PALETTE_SIZE + 1);
}

/**
 * 段 → 宽度百分比字符串（保留两位，避免长小数把 HTML 撑脏）。
 * @param {number} pct
 * @returns {string}
 */
function widthStyle(pct) {
  const value = Number.isFinite(Number(pct)) ? Math.max(0, Math.min(100, Number(pct))) : 0;
  return 'width:' + value.toFixed(2) + '%';
}

/**
 * 统一入口：条目 + 总量 → 占用条模型。
 *
 * @param {Array<{id?:string,label?:string,bytes?:number,value?:number,mb?:number}>} items
 * @param {object} [options] 透传给 `buildUsageBarModel`（totalBytes / minSegmentPct / topN / warnPct / dangerPct）
 * @returns {ReturnType<typeof buildUsageBarModel>}
 */
export function usageBarModel(items, options) {
  return buildUsageBarModel(items, options);
}

/**
 * 判定「空态」：没有任何可显示体积。
 *
 * 空态必须给可读引导，不许留一条 100% 灰条（模型对空输入不产出剩余段，
 * 渲染层据此显示空态文案）。
 *
 * @param {ReturnType<typeof buildUsageBarModel>} model
 * @returns {boolean}
 */
export function usageBarIsEmpty(model) {
  const segments = Array.isArray(model?.segments) ? model.segments : [];
  if (!segments.some((s) => s.kind !== 'remainder')) return true;
  return !(Number(model?.totals?.usedBytes) > 0);
}

/**
 * 告警等级 → `data-level` 值（供 CSS 分级配色）。
 * @param {string} level ok|warn|danger|unknown
 * @returns {string}
 */
export function usageLevelAttr(level) {
  return ['ok', 'warn', 'danger'].includes(String(level)) ? String(level) : 'unknown';
}

/**
 * 渲染**堆叠段**（`#si-bar` / `.vol-chart` 的色带共用一个形状）。
 *
 * 每段带 `title`（标签 · 体积）与 `data-seg-id`，图例据此联动点击。
 * 剩余段用 `is-remainder` 灰底，不参与调色板，避免把「空」画成有内容的颜色。
 *
 * @param {ReturnType<typeof buildUsageBarModel>} model
 * @param {object} [options]
 * @param {(seg:object)=>string} [options.labelOf] 段的显示名（调用方本地化）
 * @param {(bytes:number)=>string} [options.sizeOf] 体积格式化（调用方注入，禁止本模块硬编码单位）
 * @param {string} [options.className] 额外类名
 * @param {(seg:object,index:number)=>string} [options.colorOf] 覆盖配色（图表卡按调色板顺序）
 * @returns {string}
 */
export function usageStackHtml(model, options = {}) {
  const labelOf = typeof options.labelOf === 'function' ? options.labelOf : (seg) => String(seg?.label || '');
  const sizeOf = typeof options.sizeOf === 'function' ? options.sizeOf : (bytes) => String(bytes);
  const colorOf = typeof options.colorOf === 'function'
    ? options.colorOf
    : (seg) => (seg.kind === 'remainder' ? 'is-remainder' : usageColorClass(seg.colorIndex));
  const extra = String(options.className || '').trim();
  /* bare=true：只输出段，不包 .usage-stack 外壳。
     用于调用方已有自己的容器（#si-bar / .vc-stack），避免卡片套卡片式双重底色。 */
  const bare = options.bare === true;
  const segments = Array.isArray(model?.segments) ? model.segments : [];
  const parts = segments.map((seg, index) => {
    const label = labelOf(seg);
    const title = seg.kind === 'remainder'
      ? (seg.freeLabel || '')
      : [label, sizeOf(seg.bytes)].filter(Boolean).join(' · ');
    return '<span class="usage-seg ' + colorOf(seg, index) + '" data-seg-id="'
      + escapeHtml(String(seg.id || '')) + '" data-seg-kind="' + escapeHtml(String(seg.kind || 'item')) + '"'
      + ' style="' + widthStyle(seg.pct) + '"'
      + (escapeHtml(String(title)) ? ' title="' + escapeHtml(String(title)) + '"' : '')
      + '></span>';
  }).join('');
  if (bare) return parts;
  return '<div class="usage-stack' + (extra ? ' ' + extra : '') + '" data-level="'
    + usageLevelAttr(model?.level) + '">' + parts + '</div>';
}

/**
 * 渲染**单条填充**（`#quota-head` 的两行各是一个已用占比条）。
 *
 * @param {ReturnType<typeof buildUsageBarModel>} model
 * @param {object} [options]
 * @param {boolean} [options.unknownTotal] 总量未知：不画百分比，只画已用填充并标注
 * @returns {string}
 */
export function usageFillHtml(model, options = {}) {
  const usedPct = Number(model?.totals?.usedPct);
  const pct = Number.isFinite(usedPct) ? Math.max(0, Math.min(100, usedPct)) : 0;
  const level = usageLevelAttr(model?.level);
  /* 总量未知时不显示「已用/总量」刻度，但填充仍按各项之和自洽（模型已说明）。 */
  return '<span class="usage-fill" data-level="' + level + '" style="' + widthStyle(pct) + '"'
    + (options.unknownTotal ? ' data-unknown-total="1"' : '') + '></span>';
}

/**
 * 渲染**图例**（与堆叠段同源、同色，标签与体积都来自模型）。
 *
 * 图例项带 `data-legend-seg`（段 id），点击联动由调用方决定
 * （例如图表卡按分类跳转/勾选），本模块只负责同源渲染。
 *
 * @param {ReturnType<typeof buildUsageBarModel>} model
 * @param {object} [options]
 * @param {(seg:object)=>string} [options.labelOf]
 * @param {(bytes:number)=>string} [options.sizeOf]
 * @param {number} [options.limit] 最多显示几项（0 = 全部）
 * @param {(seg:object,index:number)=>string} [options.colorOf]
 * @param {string} [options.className]
 * @returns {string}
 */
export function usageLegendHtml(model, options = {}) {
  const labelOf = typeof options.labelOf === 'function' ? options.labelOf : (seg) => String(seg?.label || '');
  const sizeOf = typeof options.sizeOf === 'function' ? options.sizeOf : (bytes) => String(bytes);
  const colorOf = typeof options.colorOf === 'function'
    ? options.colorOf
    : (seg) => (seg.kind === 'remainder' ? 'is-remainder' : usageColorClass(seg.colorIndex));
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(0, Math.trunc(Number(options.limit))) : 0;
  const extra = String(options.className || '').trim();
  const all = (Array.isArray(model?.segments) ? model.segments : []).filter((s) => s.kind !== 'remainder');
  const rows = limit > 0 ? all.slice(0, limit) : all;
  const items = rows.map((seg, index) => '<span class="usage-legend-item" data-legend-seg="'
    + escapeHtml(String(seg.id || '')) + '">'
    + '<i class="usage-legend-dot ' + colorOf(seg, index) + '"></i>'
    + '<span class="usage-legend-label">' + escapeHtml(labelOf(seg)) + '</span>'
    + '<span class="usage-legend-pct">' + escapeHtml(sizeOf(seg.bytes)) + '</span>'
    + '</span>').join('');
  return '<div class="usage-legend' + (extra ? ' ' + extra : '') + '">' + items + '</div>';
}
