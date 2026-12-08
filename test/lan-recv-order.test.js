import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  RECV_SETTLE,
  createReceiveGuard,
  createSessionRegistry,
} from '../src/core/lan-transfer.js';

/**
 * 2026-12-08：`q_done` 早于最后一帧二进制数据的竞态（HANDOFF §2.3 第 3 项）。
 *
 * 旧实现的失败路径：最后一帧刚 push 进攒批器，`q_done` 先到 ⇒ flush 与写链交错
 * ⇒ finalize 读到残缺内容 ⇒ 摘要不符 ⇒ 删除完好的半成品并回 q_err。
 * 下面每个用例都直接锁住「不得在字节未对齐时收尾」。
 */
describe('createReceiveGuard · q_done 与末帧的顺序保证', () => {
  it('全部字节先到、再收 q_done ⇒ 允许收尾', () => {
    const guard = createReceiveGuard({ taskId: 't1' });
    guard.onChunk(512);
    guard.onChunk(488);
    const verdict = guard.onDone({ bytes: 1000, digest: 'abc' });
    expect(verdict.state).toBe(RECV_SETTLE.COMPLETE);
    expect(verdict.canFinalize).toBe(true);
    expect(verdict.receivedBytes).toBe(1000);
    expect(verdict.missingBytes).toBe(0);
    expect(guard.isSettled()).toBe(true);
  });

  it('q_done 早于末帧 ⇒ 拒绝收尾（incomplete），末帧到达后 recheck 才放行', () => {
    const guard = createReceiveGuard({ taskId: 't2' });
    guard.onChunk(900);

    const early = guard.onDone({ bytes: 1000, digest: 'abc' });
    expect(early.state).toBe(RECV_SETTLE.INCOMPLETE);
    expect(early.canFinalize).toBe(false);
    expect(early.missingBytes).toBe(100);
    expect(guard.isSettled()).toBe(false);

    // 末帧到达（这是竞态的主路径）
    guard.onChunk(100);
    const late = guard.recheck();
    expect(late.state).toBe(RECV_SETTLE.COMPLETE);
    expect(late.canFinalize).toBe(true);
    expect(late.receivedBytes).toBe(1000);
    expect(guard.isSettled()).toBe(true);
  });

  it('字节多于声明 ⇒ overflow，且不允许收尾', () => {
    const guard = createReceiveGuard({ taskId: 't3' });
    guard.onChunk(1000);
    guard.onChunk(24);
    const verdict = guard.onDone({ bytes: 1000 });
    expect(verdict.state).toBe(RECV_SETTLE.OVERFLOW);
    expect(verdict.canFinalize).toBe(false);
    expect(guard.isSettled()).toBe(false);
  });

  it('对端未声明总量 ⇒ 允许收尾但如实标注 declaredKnown=false（不编造对齐）', () => {
    const guard = createReceiveGuard({ taskId: 't4' });
    guard.onChunk(321);
    const verdict = guard.onDone({});
    expect(verdict.state).toBe(RECV_SETTLE.COMPLETE);
    expect(verdict.canFinalize).toBe(true);
    expect(verdict.declaredKnown).toBe(false);
    expect(verdict.missingBytes).toBeNull();
  });

  it('重复 q_done 幂等：判决不变、账本不被改写', () => {
    const guard = createReceiveGuard({ taskId: 't5' });
    guard.onChunk(10);
    const first = guard.onDone({ bytes: 10, digest: 'd1' });
    const second = guard.onDone({ bytes: 10, digest: 'd2' });
    expect(first.state).toBe(RECV_SETTLE.COMPLETE);
    expect(second.state).toBe(RECV_SETTLE.COMPLETE);
    expect(second.receivedBytes).toBe(10);
    expect(guard.isSettled()).toBe(true);
  });

  it('未收 q_done 时 recheck 一律 incomplete（不得凭空收尾）', () => {
    const guard = createReceiveGuard({ taskId: 't6' });
    guard.onChunk(5);
    expect(guard.recheck().state).toBe(RECV_SETTLE.INCOMPLETE);
    expect(guard.recheck().canFinalize).toBe(false);
  });
});

/**
 * 接线层防回归（#36 P1-2）。
 *
 * 背景：这两个原语在 core 里早已实现、也早有单测，但 `src/ui/lan-transfer-panel.js`
 * **0 处消费** —— 测试全绿而真机没有保护。下面按源码事实断言「接线确实存在」，
 * 因为面板本身依赖 DOM/RTCPeerConnection，Node 里只能做静态契约检查。
 */
describe('接线层必须真的消费这两个原语（#36 P1-2）', () => {
  const panelSource = readFileSync(
    new URL('../src/ui/lan-transfer-panel.js', import.meta.url),
    'utf8',
  );

  it('import 了 createReceiveGuard / createSessionRegistry / RECV_SETTLE', () => {
    expect(panelSource).toMatch(/from '\.\.\/core\/lan-transfer\.js'/);
    for (const name of ['createReceiveGuard', 'createSessionRegistry', 'RECV_SETTLE']) {
      expect(panelSource).toContain(name);
    }
  });

  it('每个数据帧都记账，且 q_done 走 onDone 判决（不是无条件 finalize）', () => {
    // 到达即记账：onChunk 必须出现在两个 onmessage 里（legacy + peer）。
    expect(panelSource).toMatch(/legacyRecvGuard\(\)\?\.onChunk\(chunk\.byteLength\)/);
    expect(panelSource).toMatch(/peerRecvGuard\(\)\?\.onChunk\(chunk\.byteLength\)/);
    // q_done 必须先判决：INCOMPLETE 时**不得**进 finishReceive。
    expect(panelSource).toMatch(/verdict\.state === RECV_SETTLE\.INCOMPLETE/);
    expect(panelSource).toMatch(/onDone\(\{ bytes: expected/);
  });

  it('收尾按会话分开：closeSession 必须接受 key，且失败路径只关 legacy', () => {
    expect(panelSource).toMatch(/function closeSession\(key = LEGACY_SESSION_KEY\)/);
    // failRecv 属于 legacy 接收路径，不得把 peer 的 sink 一起关掉。
    // 用 [\s\S] 而不是 \n：本文件按仓库 .gitattributes 存 LF，被断言的面板文件是 CRLF。
    expect(panelSource).toMatch(/closeSession\(LEGACY_SESSION_KEY\);[\s\S]{0,120}lan\.log\.recvFailed/);
  });

  it('lanMode 不再是死控件（setMode 必须有真实分支）', () => {
    expect(panelSource).toMatch(/function setMode\(mode\)/);
    expect(panelSource).toMatch(/if \(next === lanMode\) return;/);
  });
});

describe('createSessionRegistry · legacy 与 peer 会话隔离', () => {
  it('close(legacy) 不得误关 peer 的 sink', () => {
    const closed = [];
    const registry = createSessionRegistry({ onClose: (key, sink) => closed.push({ key, sink }) });
    const legacySink = { kind: 'legacy', bytes: 1 };
    const peerSink = { kind: 'peer', bytes: 2 };
    registry.set('legacy', { sink: legacySink, fileId: 'a' });
    registry.set('peer', { sink: peerSink, fileId: 'b' });

    expect(registry.close('legacy')).toBe(true);
    expect(closed).toEqual([{ key: 'legacy', sink: legacySink }]);
    // peer 仍在册且 sink 未被清理
    expect(registry.keys()).toEqual(['peer']);
    expect(registry.sink('peer')).toBe(peerSink);
  });

  it('sink() 不回落：未知 key 返回 null', () => {
    const registry = createSessionRegistry();
    registry.set('peer', { sink: { kind: 'peer' } });
    expect(registry.sink('legacy')).toBeNull();
    expect(registry.sink('peer')).toEqual({ kind: 'peer' });
  });

  it('detach 只摘 sink 引用，会话本身仍在册', () => {
    const registry = createSessionRegistry();
    const sink = { kind: 'peer' };
    registry.set('peer', { sink, fileId: 'x' });
    expect(registry.detach('peer')).toBe(sink);
    expect(registry.sink('peer')).toBeNull();
    expect(registry.get('peer')).toMatchObject({ fileId: 'x' });
    expect(registry.size).toBe(1);
  });

  it('closeAll 是显式全局收尾，返回被关闭的 key', () => {
    const closed = [];
    const registry = createSessionRegistry({ onClose: (key) => closed.push(key) });
    registry.set('legacy', { sink: { kind: 'legacy' } });
    registry.set('peer', { sink: { kind: 'peer' } });
    const keys = registry.closeAll().sort();
    expect(keys).toEqual(['legacy', 'peer']);
    expect(closed.sort()).toEqual(['legacy', 'peer']);
    expect(registry.size).toBe(0);
  });

  it('close 未知 key 返回 false（不抛、不误关别的会话）', () => {
    const registry = createSessionRegistry();
    registry.set('legacy', { sink: { kind: 'legacy' } });
    expect(registry.close('peer')).toBe(false);
    expect(registry.size).toBe(1);
  });

  it('收尾回调抛错不得阻断关闭', () => {
    const registry = createSessionRegistry({
      onClose: () => { throw new Error('boom'); },
    });
    registry.set('peer', { sink: {} });
    expect(() => registry.close('peer')).not.toThrow();
    expect(registry.size).toBe(0);
  });
});
