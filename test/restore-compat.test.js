import { describe, it, expect } from 'vitest';
import {
  canRestoreLayout,
  describeLayout,
  NEED_CONVERT_REASON,
  SAME_FAMILY_DIFFERENT_HOST_REASON,
  PARTIAL_DELTA_REASON,
  needsSameFamilyConfirmation,
  assessDeltaPackage,
} from '../src/core/restore-compat.js';

const HOST_PLATFORMS = ['st', 'luker', 'tt', 'pt'];
const LAYOUTS = ['st', 'l', 'tt', 'pt', '', 'unknown'];

// 期望矩阵：宿主目录族 {st,luker}=flat、{tt,pt}=prefixed；
// 布局族 {st,l}=flat、{tt,pt}=prefixed、{'',unknown}=未知（拒）。
const FLAT_HOSTS = new Set(['st', 'luker']);
const FLAT_LAYOUTS = new Set(['st', 'l']);
const PREFIXED_HOSTS = new Set(['tt', 'pt']);
const PREFIXED_LAYOUTS = new Set(['tt', 'pt']);

function expectedOk(host, layout) {
  return (FLAT_HOSTS.has(host) && FLAT_LAYOUTS.has(layout))
    || (PREFIXED_HOSTS.has(host) && PREFIXED_LAYOUTS.has(layout));
}

describe('canRestoreLayout · 全组合矩阵', () => {
  for (const host of HOST_PLATFORMS) {
    for (const layout of LAYOUTS) {
      const label = `${host} × ${layout || '<空>'}`;
      it(label, () => {
        expect(canRestoreLayout(host, layout).ok).toBe(expectedOk(host, layout));
      });
    }
  }
});

describe('canRestoreLayout · 未知布局一律拒绝', () => {
  for (const host of HOST_PLATFORMS) {
    it(`空 layout 被 ${host} 拒绝`, () => {
      expect(canRestoreLayout(host, '').ok).toBe(false);
      expect(canRestoreLayout(host, '').reasonKey).toBe(NEED_CONVERT_REASON);
    });
    it(`unknown layout 被 ${host} 拒绝`, () => {
      expect(canRestoreLayout(host, 'unknown').ok).toBe(false);
      expect(canRestoreLayout(host, 'unknown').reasonKey).toBe(NEED_CONVERT_REASON);
    });
  }
});

describe('canRestoreLayout · l 与 luker 等价', () => {
  it("layout 'l' 与 'luker' 等价", () => {
    for (const host of HOST_PLATFORMS) {
      expect(canRestoreLayout(host, 'l')).toEqual(canRestoreLayout(host, 'luker'));
    }
  });
  it("hostPlatform 'l' 与 'luker' 等价", () => {
    for (const layout of [...LAYOUTS, 'luker']) {
      expect(canRestoreLayout('l', layout)).toEqual(canRestoreLayout('luker', layout));
    }
  });
});

describe('canRestoreLayout · reasonKey 与 ok 严格互斥', () => {
  it('全组合下 ok 为真当且仅当 reasonKey 为空串', () => {
    for (const host of HOST_PLATFORMS) {
      for (const layout of [...LAYOUTS, 'luker']) {
        const { ok, reasonKey } = canRestoreLayout(host, layout);
        if (ok) {
          expect(reasonKey).toBe('');
        } else {
          expect(reasonKey).toBe(NEED_CONVERT_REASON);
        }
        expect(ok === (reasonKey === '')).toBe(true);
      }
    }
  });
});

describe('describeLayout', () => {
  it("'l' 归一为 'luker'", () => {
    expect(describeLayout('l')).toBe('luker');
  });
  it("'luker' 幂等返回 'luker'", () => {
    expect(describeLayout('luker')).toBe('luker');
  });
  it('其它布局原样返回', () => {
    expect(describeLayout('st')).toBe('st');
    expect(describeLayout('tt')).toBe('tt');
    expect(describeLayout('pt')).toBe('pt');
  });
});

/* ───── 2026-12-06 审计 C-1：同族 ≠ 等价，必须能区分 hostMatch ───── */

describe('canRestoreLayout · 同族 / 同宿主细分（C-1 回归）', () => {
  it('同宿主 ⇒ sameFamily 且 hostMatch 都为真', () => {
    for (const host of ['st', 'luker', 'tt', 'pt']) {
      const v = canRestoreLayout(host, host);
      expect(v).toMatchObject({ ok: true, reasonKey: '', sameFamily: true, hostMatch: true });
    }
  });

  it("st↔luker 同族但 hostMatch=false（不是「回到原宿主」)", () => {
    for (const [host, layout] of [['st', 'l'], ['luker', 'st'], ['st', 'luker'], ['l', 'st']]) {
      const v = canRestoreLayout(host, layout);
      expect(v.ok).toBe(true);
      expect(v.sameFamily).toBe(true);
      expect(v.hostMatch).toBe(false);
    }
  });

  it('tt↔pt 同族但 hostMatch=false', () => {
    for (const [host, layout] of [['tt', 'pt'], ['pt', 'tt']]) {
      const v = canRestoreLayout(host, layout);
      expect(v.ok).toBe(true);
      expect(v.sameFamily).toBe(true);
      expect(v.hostMatch).toBe(false);
    }
  });

  it('跨族时 sameFamily/hostMatch 都为 false（不得被当作可放行）', () => {
    for (const [host, layout] of [['st', 'tt'], ['st', 'pt'], ['tt', 'st'], ['pt', 'l']]) {
      const v = canRestoreLayout(host, layout);
      expect(v.ok).toBe(false);
      expect(v.sameFamily).toBe(false);
      expect(v.hostMatch).toBe(false);
      expect(v.reasonKey).toBe(NEED_CONVERT_REASON);
    }
  });

  it('大小写 / 空白不敏感（ST, Luker, PT）', () => {
    expect(canRestoreLayout(' ST ', ' l ').ok).toBe(true);
    expect(canRestoreLayout('Luker', 'ST').hostMatch).toBe(false);
    expect(canRestoreLayout('PT', 'TT').sameFamily).toBe(true);
  });
});

describe('needsSameFamilyConfirmation · 二次确认判据', () => {
  it('同族不同宿主 ⇒ 需要确认并给出 key', () => {
    const v = needsSameFamilyConfirmation('st', 'l');
    expect(v.required).toBe(true);
    expect(v.reasonKey).toBe(SAME_FAMILY_DIFFERENT_HOST_REASON);
  });

  it('同宿主 ⇒ 不需要确认', () => {
    for (const host of ['st', 'luker', 'tt', 'pt']) {
      expect(needsSameFamilyConfirmation(host, host)).toEqual({ required: false, reasonKey: '' });
    }
  });

  it('跨族 / 未知 ⇒ 不要求确认（因为压根不放行，先转换）', () => {
    for (const [host, layout] of [['st', 'tt'], ['tt', 'st'], ['st', 'unknown'], ['pt', '']]) {
      expect(needsSameFamilyConfirmation(host, layout).required).toBe(false);
    }
  });
});

describe('assessDeltaPackage · 残缺包不得伪装完整包（C-2 回归）', () => {
  const wellFormed = {
    type: 'delta-patch',
    baseArchiveName: 'base.zip',
    changes: { added: ['a'], modified: ['b'], deleted: ['c'] },
  };

  it('非增量包 ⇒ 可整包恢复，不给 reasonKey', () => {
    for (const input of [null, undefined, {}, 'x', 0]) {
      expect(assessDeltaPackage(input)).toEqual({ isDelta: false, bulkRestorable: true, reasonKey: '' });
    }
  });

  it('结构完好的增量包 ⇒ 禁止整包恢复（必须先合并基准包）', () => {
    const v = assessDeltaPackage(wellFormed);
    expect(v.isDelta).toBe(true);
    expect(v.bulkRestorable).toBe(false);
    expect(v.reasonKey).toBe(PARTIAL_DELTA_REASON);
  });

  it('结构异常的清单同样拒绝，绝不当完整包放行', () => {
    for (const broken of [
      { type: 'delta-patch' },
      { type: 'weird', changes: { added: [], modified: [], deleted: [] } },
      { type: 'delta-patch', changes: { added: [] } },
      { type: 'delta-patch', changes: 'nope' },
    ]) {
      const v = assessDeltaPackage(broken);
      expect(v.isDelta).toBe(true);
      expect(v.bulkRestorable).toBe(false);
      expect(v.reasonKey).toBe(PARTIAL_DELTA_REASON);
    }
  });
});
