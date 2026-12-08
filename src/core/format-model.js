/**
 * 字节 / 体积 / 耗时 / 速率格式化 —— **唯一真源**（2026-12-08 主人明令去重归一）。
 *
 * 与 `size-model.js` 的分工（不要混）：
 * - `size-model.js`：体积**测量与预测**（压缩比、ZIP 开销、分卷、置信区间），是数学；
 * - 本模块：体积**格式化**（字节 → 人话），只做展示，不参与任何估算。
 *
 * 为什么必须收成一份：同一件事「把字节数变人话」在本仓曾有四份实现
 * （`chart-model.fmtMB`、`lan-transfer.formatBytes/formatRate/formatDuration`、
 * `storage-inspector-model.formatSize/formatSizeOrUnknown`、
 * `export-queue.formatBytes`）。后果是同一个包在包卡显示 `12.3 MB`、
 * 在配额条显示 `12 MB`、在传输面板显示 `12.30 MB`，用户无法对账（G-34 数据同源）。
 *
 * 历史调用方保留各自导出名，改为**从本模块重导出**——调用方零改动，实现只有一份。
 * 纯逻辑、零 DOM、零 IO，浏览器与 Node 同构（含 `file://` 离线产物）。
 */

/** 一 MB 的字节数（与 `size-model.BYTES_PER_MB` 同值；体积换算禁止再写别的常量）。 */
export const BYTES_PER_MB = 1024 * 1024;

const UNITS = Object.freeze(['B', 'KB', 'MB', 'GB', 'TB']);

/**
 * 字节 → 人类可读（二进制单位）。
 *
 * 约定（G-34 数据同源 / 铁律 5 数据正确性）：
 * - 非零字节**绝不显示成 `0 B`**：`< 1024` 一律给整数字节；
 * - `>= 100` 时不带小数（`512 MB`），减少视觉噪音；其余最多一位小数；
 * - 非法或负值按 0 处理，绝不返回 `NaN`。
 *
 * @param {number} bytes
 * @returns {string} `0 B` / `462 B` / `1.5 KB` / `12.3 MB` / `1.2 GB`
 */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${UNITS[unit]}`;
}

/**
 * `formatBytes` 的别名（历史命名为 `formatSize` 的调用方直接复用）。
 * @param {number} bytes
 * @returns {string}
 */
export function formatSize(bytes) {
  return formatBytes(bytes);
}

/**
 * 字节 → 人类可读；读不到时返回 `?`（**禁止假 0**）。
 *
 * 与 `formatSize` 分开的理由：调用方必须能区分「真的是 0 字节」与「体积没读到」。
 * 旧实现把两者都渲染成 `0 B`，用户会误判为「工作区是空的」。
 * @param {unknown} bytes
 * @returns {string}
 */
export function formatSizeOrUnknown(bytes) {
  if (bytes === null || bytes === undefined) return '?';
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '?';
  return formatBytes(n);
}

/**
 * MB → 人类可读（包卡 `.pkg-meta` 就来自这里）。
 *
 * ⚠️ `< 1 KB` 一律用字节单位：旧实现 `Math.round(mb * 1000)` 会把真实 462 字节
 * 显示成 `0 KB`，与真正空文件无法区分（铁律 5）。
 * @param {number} mb
 * @returns {string}
 */
export function fmtMB(mb) {
  const n = Number(mb) || 0;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} GB`;
  if (n >= 1) return `${Math.round(n * 10) / 10} MB`;
  const bytes = n * BYTES_PER_MB;
  if (bytes >= 1024) return `${Math.round(n * 1000)} KB`;
  return `${Math.max(0, Math.round(bytes))} B`;
}

/**
 * 字节 → MB（保留三位小数，0 字节保持 0）。
 * @param {number} bytes
 * @returns {number}
 */
export function toMb(bytes) {
  const n = Number(bytes) || 0;
  return n > 0 ? Math.round((n / BYTES_PER_MB) * 1000) / 1000 : 0;
}

/**
 * 毫秒 → 可读时长（`23秒` / `1分23秒`）。**唯一实现**
 * （合并 `lan-transfer.formatDuration` 与 `stage-timings.formatDuration` 两份）。
 *
 * 不用 `Intl.RelativeTimeFormat`：这是**耗时**而不是时间点，且离线产物要求零 locale 数据。
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes}分${seconds}秒` : `${minutes}分`;
}

/**
 * 速率 → 可读文本（`12.3 MB/s`）；非正值返回破折号（不假 0）。
 * @param {number} bytesPerSecond
 * @returns {string}
 */
export function formatRate(bytesPerSecond) {
  const n = Number(bytesPerSecond) || 0;
  if (n <= 0) return '—';
  return `${formatBytes(n)}/s`;
}
