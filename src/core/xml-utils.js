/**
 * 轻量 XML 实体解码与标签提取（纯逻辑，零 DOM / 零 Node 专有 API）。
 *
 * 唯一真源：供 S3 (`s3-client.js`) 与 WebDAV (`webdav-client.js`) 共用，
 * 消除两处重复维护的实体反转义与正则标签提取实现。
 */

const TAG_RE_CACHE = new Map();

/**
 * XML 实体反转义（含十进制与十六进制数字字符引用）。
 *
 * `&amp;` 必须最后解：先解会把 `&amp;lt;` 变成 `<`（双重解码错误）。
 * @param {unknown} text
 * @returns {string}
 */
export function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (whole, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (whole, code) => {
      const n = parseInt(code, 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    })
    .replace(/&amp;/g, '&');
}

/**
 * 从 XML 文本中提取首个匹配标签的内容并反转义。
 *
 * 按 `(tag, namespaced)` 缓存编译后的正则，避免 PROPFIND / ListObjectsV2 热路径重复编译。
 * @param {unknown} xml
 * @param {string} tag
 * @param {{ namespaced?: boolean }} [options]
 * @returns {string}
 */
export function pickXmlTag(xml, tag, { namespaced = false } = {}) {
  const key = `${namespaced ? 'ns:' : ''}${tag}`;
  let re = TAG_RE_CACHE.get(key);
  if (!re) {
    re = namespaced
      ? new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'i')
      : new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
    TAG_RE_CACHE.set(key, re);
  }
  const match = re.exec(String(xml || ''));
  return match ? decodeXmlEntities(match[1].trim()) : '';
}
