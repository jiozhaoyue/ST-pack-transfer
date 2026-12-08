import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveDocsUrl,
  resolveFeedbackChannels,
} from '../src/core/upstream-resolver.js';
import {
  DIAG_CODES,
  ERROR_GUIDANCE,
  classifyTaskError,
  guidanceForCode,
} from '../src/core/task-diagnostics.js';
import { KB_CHANNELS } from '../src/shared/kb/generated.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* 2026-12-08 主人明令：反馈渠道与文档地址严禁硬编码在业务代码，
   一律经 channels.json → KB_CHANNELS → resolveFeedbackChannels / resolveDocsUrl。 */
describe('resolveFeedbackChannels · 渠道动态解析', () => {
  const coords = { upstream: { owner: 'jiozhaoyue', repo: 'ST-pack-transfer' } };

  it('推荐渠道为 GitHub Issue，地址由坐标派生（不含主机名硬编码）', () => {
    const result = resolveFeedbackChannels({ coords });
    expect(result.available).toBe(true);
    expect(result.recommended).toBeTruthy();
    expect(result.recommended.kind).toBe('github-issue');
    expect(result.recommended.url).toBe('https://github.com/jiozhaoyue/ST-pack-transfer/issues');
    expect(result.recommended.provenance).toBe('derived');
  });

  it('社区渠道地址来自配置真源，且排在推荐渠道之后', () => {
    const result = resolveFeedbackChannels({ coords });
    const community = result.channels.find((c) => c.kind === 'community-post');
    expect(community).toBeTruthy();
    expect(community.provenance).toBe('config');
    expect(community.url).toBeTruthy();
    // priority 升序：GitHub 优先
    expect(result.channels[0].kind).toBe('github-issue');
    expect(community.priority).toBeGreaterThan(result.channels[0].priority);
  });

  it('labelKey / summaryKey 指向 kb.channel.*（文案走 i18n，不在 core 持有自然语言）', () => {
    const result = resolveFeedbackChannels({ coords });
    for (const channel of result.channels) {
      expect(channel.labelKey).toBe(`kb.channel.${channel.id}.label`);
      expect(channel.summaryKey).toBe(`kb.channel.${channel.id}.summary`);
      expect(channel).not.toHaveProperty('label');
      expect(channel).not.toHaveProperty('summary');
    }
  });

  it('坐标缺失 ⇒ derived 渠道不可用（url 为空串），不拼猜测地址', () => {
    const result = resolveFeedbackChannels({ coords: null });
    const gh = result.channels.find((c) => c.kind === 'github-issue');
    expect(gh.url).toBe('');
    expect(gh.provenance).toBe('unavailable');
    // 配置渠道仍可用 ⇒ available 为 true，但推荐项为 null（推荐项是 GitHub）
    expect(result.available).toBe(true);
    expect(result.recommended).toBeNull();
  });

  it('override 按 id 覆盖地址，provenance 如实标 override', () => {
    const result = resolveFeedbackChannels({
      coords,
      override: { 'github-issue': 'https://example.invalid/issues' },
    });
    const gh = result.channels.find((c) => c.kind === 'github-issue');
    expect(gh.url).toBe('https://example.invalid/issues');
    expect(gh.provenance).toBe('override');
  });

  it('真源里 derived 渠道不得自带 url（否则绕过动态溯源）', () => {
    for (const channel of KB_CHANNELS) {
      if (channel.origin === 'derived') {
        expect(channel).not.toHaveProperty('url');
      }
    }
  });
});

describe('resolveDocsUrl · 文档站地址', () => {
  it('由坐标派生站点根并拼 slug', () => {
    expect(resolveDocsUrl('restore', { coords: { owner: 'o', repo: 'r' } }))
      .toBe('https://o.github.io/r/restore.html');
  });

  it('英文页拼 .en 后缀；显式 baseUrl 优先于坐标', () => {
    expect(resolveDocsUrl('faq', { coords: { owner: 'o', repo: 'r' }, lang: 'en' }))
      .toBe('https://o.github.io/r/faq.en.html');
    expect(resolveDocsUrl('restore', { coords: { owner: 'o', repo: 'r' }, baseUrl: 'https://x.test/docs/' }))
      .toBe('https://x.test/docs/restore.html');
  });

  it('非法 slug 与缺失坐标一律返回空串（调用方隐藏入口，不给坏链接）', () => {
    expect(resolveDocsUrl('', { coords: { owner: 'o', repo: 'r' } })).toBe('');
    expect(resolveDocsUrl('../etc/passwd', { coords: { owner: 'o', repo: 'r' } })).toBe('');
    expect(resolveDocsUrl('https://evil.test/x', { coords: { owner: 'o', repo: 'r' } })).toBe('');
    expect(resolveDocsUrl('restore', {})).toBe('');
    expect(resolveDocsUrl('restore', { coords: { owner: '', repo: '' } })).toBe('');
  });
});

describe('ERROR_GUIDANCE · 每个错误码的三联引导齐全', () => {
  const allCodes = Object.values(DIAG_CODES);

  it('每个错误码都有引导，且字段齐备', () => {
    for (const code of allCodes) {
      const g = ERROR_GUIDANCE[code];
      expect(g, `缺 ${code} 的引导`).toBeTruthy();
      expect(typeof g.helpTopic).toBe('string');
      expect(g.helpTopic.length).toBeGreaterThan(0);
      expect(typeof g.docSlug).toBe('string');
      expect(g.docSlug.length).toBeGreaterThan(0);
      expect(typeof g.suggestLog).toBe('boolean');
    }
  });

  it('未知码回退到 UNKNOWN 的引导（UI 不必判空）', () => {
    expect(guidanceForCode('NOT_A_CODE')).toBe(ERROR_GUIDANCE[DIAG_CODES.UNKNOWN]);
    expect(guidanceForCode(null)).toBe(ERROR_GUIDANCE[DIAG_CODES.UNKNOWN]);
  });

  it('诊断对象携带引导与关联 id；关联 id 两端同源', () => {
    const diag = classifyTaskError(new Error('boom'), 'convert', { correlationId: 'cid-1' });
    expect(diag.correlationId).toBe('cid-1');
    expect(diag.helpTopic).toBe(ERROR_GUIDANCE[diag.code].helpTopic);
    expect(diag.docSlug).toBe(ERROR_GUIDANCE[diag.code].docSlug);
    expect(diag.suggestLog).toBe(ERROR_GUIDANCE[diag.code].suggestLog);
  });

  it('未给关联 id 时为空串（不伪造）', () => {
    expect(classifyTaskError(new Error('boom'), 'convert').correlationId).toBe('');
  });

  it('进程级未捕获异常优先归类，不被文本特征抢走', () => {
    // message 里刻意含「读取失败」字样：若让 IO 模式先命中就会误报数据包损坏
    const err = Object.assign(new Error('读取失败 in some unrelated handler'), {
      code: DIAG_CODES.UNHANDLED_RUNTIME,
    });
    expect(classifyTaskError(err, 'global').code).toBe(DIAG_CODES.UNHANDLED_RUNTIME);
    const rejection = Object.assign(new Error('whatever'), {
      code: DIAG_CODES.UNHANDLED_REJECTION,
    });
    expect(classifyTaskError(rejection, 'global').code).toBe(DIAG_CODES.UNHANDLED_REJECTION);
  });
});

describe('零硬编码 · 业务代码不含渠道站点地址', () => {
  const SCAN = [
    'src/core/task-diagnostics.js',
    'src/core/logger.js',
    'src/core/task-manager.js',
    'src/core/upstream-resolver.js',
  ];

  it('除 GitHub 坐标派生外，core 文件里不出现其它站点主机名', () => {
    const allowedHost = /github\.com|api\.github\.com|github\.io/;
    const offenders = [];
    for (const rel of SCAN) {
      const source = readFileSync(path.join(ROOT, rel), 'utf8');
      source.split('\n').forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
        const matches = line.match(/https?:\/\/[a-z0-9.-]+/gi) || [];
        for (const url of matches) {
          if (!allowedHost.test(url)) offenders.push(`${rel}:${idx + 1} ${url}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('诊断层不得出现任何主机名（docSlug 只是 slug）', () => {
    const source = readFileSync(path.join(ROOT, 'src/core/task-diagnostics.js'), 'utf8');
    // 排除注释后不得有 http(s):// 字面量
    const code = source
      .split('\n')
      .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
      .join('\n');
    expect(code).not.toMatch(/https?:\/\//);
  });
});
