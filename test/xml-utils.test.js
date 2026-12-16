/**
 * 共享 XML 工具（entity decode + tolerant tag extraction）回归测试。
 *
 * 该模块是 S3 ListObjectsV2 / Multipart 与 WebDAV PROPFIND 的共同解析底座：
 * 实体顺序、数值实体、命名空间标签与缺失标签都必须可预测，且不得双重反转义。
 */
import { describe, it, expect } from 'vitest';
import { decodeXmlEntities, pickXmlTag } from '../src/core/xml-utils.js';

describe('xml-utils: decodeXmlEntities', () => {
  it('解码五类命名实体且不双重反转义', () => {
    expect(decodeXmlEntities('A &amp; B.zip')).toBe('A & B.zip');
    expect(decodeXmlEntities('&lt;x&gt; &quot;q&quot; &apos;a&apos;')).toBe('<x> "q" \'a\'');
    expect(decodeXmlEntities('&amp;lt;')).toBe('&lt;');
    expect(decodeXmlEntities('&lt;b&gt;')).toBe('<b>');
  });

  it('解码十进制与十六进制字符引用', () => {
    expect(decodeXmlEntities('&#65;&#x42;')).toBe('AB');
    expect(decodeXmlEntities('中文 &#x4E2D;')).toBe('中文 中');
  });

  it('非法数值引用保持原样，空输入返回空串', () => {
    expect(decodeXmlEntities('&#x110000;')).toBe('&#x110000;');
    expect(decodeXmlEntities(null)).toBe('');
    expect(decodeXmlEntities(undefined)).toBe('');
  });
});

describe('xml-utils: pickXmlTag', () => {
  it('提取普通 XML 标签并反转义实体', () => {
    const xml = '<ListBucketResult><Key>A &amp; B.zip</Key><Size>12</Size></ListBucketResult>';
    expect(pickXmlTag(xml, 'Key')).toBe('A & B.zip');
    expect(pickXmlTag(xml, 'Size')).toBe('12');
    expect(pickXmlTag(xml, 'Missing')).toBe('');
  });

  it('namespaced 模式兼容带前缀标签与无前缀标签', () => {
    const xml = '<d:multistatus><d:href>%2Fdav%2FA%20%26amp%3B%20B.zip</d:href></d:multistatus>';
    expect(pickXmlTag(xml, 'href', { namespaced: true }))
      .toBe('%2Fdav%2FA%20%26amp%3B%20B.zip');
    expect(pickXmlTag('<href>plain</href>', 'href', { namespaced: true })).toBe('plain');
  });

  it('大小写不敏感并裁剪首尾空白', () => {
    expect(pickXmlTag('<uploadid>  abc-1  </uploadid>', 'UploadId')).toBe('abc-1');
  });
});
