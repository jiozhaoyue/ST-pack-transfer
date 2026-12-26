import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_PUBLIC_STUN_SERVERS,
  readRtcNetworkConfig,
  saveRtcNetworkConfig,
  resolveRtcIceServers,
  createSignalingRoom,
  fetchSignalingRoom,
  submitSignalingAnswer,
} from '../src/core/lan-transfer.js';

describe('ST-pack-transfer cross-network WebRTC STUN & signaling', () => {
  it('enables public STUN servers by default and supports offline LAN-only toggle + custom TURN', () => {
    const def = resolveRtcIceServers(readRtcNetworkConfig(null));
    expect(def.iceServers.map((s) => s.urls)).toEqual(DEFAULT_PUBLIC_STUN_SERVERS.map((s) => s.urls));

    const lanOnly = resolveRtcIceServers({ enablePublicStun: false, customIceServers: [] });
    expect(lanOnly.iceServers).toEqual([]);

    const withTurn = resolveRtcIceServers({
      enablePublicStun: true,
      customIceServers: [{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }],
    });
    expect(withTurn.iceServers).toHaveLength(DEFAULT_PUBLIC_STUN_SERVERS.length + 1);
    expect(withTurn.iceServers.at(-1).urls).toBe('turn:turn.example.com:3478');
  });

  it('persists RTC network config to storage', () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
    };
    saveRtcNetworkConfig({ enablePublicStun: true, signalingUrl: 'https://sig.example.workers.dev/' }, storage);
    expect(readRtcNetworkConfig(storage)).toEqual({
      enablePublicStun: true,
      customIceServers: [],
      signalingUrl: 'https://sig.example.workers.dev',
    });
  });

  it('exchanges offer and answer via lightweight signaling endpoints', async () => {
    const rooms = new Map();
    const mockFetch = vi.fn(async (url, init = {}) => {
      if (url.endsWith('/v1/room') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        rooms.set('AB12CD', { offerCode: body.offerCode, answerCode: '', expiresAt: Date.now() + 600000 });
        return new Response(JSON.stringify({ roomCode: 'AB12CD', expiresAt: Date.now() + 600000 }), { status: 201 });
      }
      if (url.endsWith('/v1/room/AB12CD/answer') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        rooms.get('AB12CD').answerCode = body.answerCode;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/v1/room/AB12CD')) {
        return new Response(JSON.stringify(rooms.get('AB12CD')), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const created = await createSignalingRoom('https://sig.example.workers.dev', 'SZC1.n.offer', { fetchImpl: mockFetch });
    expect(created.roomCode).toBe('AB12CD');
    const fetched = await fetchSignalingRoom('https://sig.example.workers.dev', 'ab12cd', { fetchImpl: mockFetch });
    expect(fetched.offerCode).toBe('SZC1.n.offer');
    await submitSignalingAnswer('https://sig.example.workers.dev', 'AB12CD', 'SZC1.n.answer', { fetchImpl: mockFetch });
    const updated = await fetchSignalingRoom('https://sig.example.workers.dev', 'AB12CD', { fetchImpl: mockFetch });
    expect(updated.answerCode).toBe('SZC1.n.answer');
  });
});
